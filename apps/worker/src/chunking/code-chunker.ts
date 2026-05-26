import type Parser from 'web-tree-sitter';
import { getParser, grammarForFile } from './parsers';
import { hashContent, estimateTokens, type ChunkRecord } from './shared';
import type { WalkedFile } from '../walker';
import * as fs from 'fs/promises';

const CHUNKABLE_NODES: Record<string, Set<string>> = {
  typescript: new Set([
    'function_declaration', 'method_definition', 'class_declaration',
    'interface_declaration', 'type_alias_declaration', 'enum_declaration',
    'lexical_declaration', 'export_statement',
  ]),
  tsx: new Set([
    'function_declaration', 'method_definition', 'class_declaration',
    'interface_declaration', 'type_alias_declaration', 'enum_declaration',
    'lexical_declaration', 'export_statement',
  ]),
  javascript: new Set([
    'function_declaration', 'method_definition', 'class_declaration',
    'lexical_declaration', 'export_statement',
  ]),
  python: new Set([
    'function_definition', 'class_definition', 'decorated_definition',
  ]),
};

const TARGET_CHUNK_SIZE = 2000;
const MAX_CHUNK_SIZE = 4000;
const MIN_CHUNK_SIZE = 200;

export async function chunkCodeFile(
  file: WalkedFile,
  _rootDir: string
): Promise<ChunkRecord[]> {
  const grammar = grammarForFile(file.extension);
  if (!grammar) return [];

  const source = await fs.readFile(file.absolutePath, 'utf-8');
  const parser = await getParser(grammar);
  if (!parser) return [];

  const tree = parser.parse(source);
  if (!tree) return [];

  const chunkableTypes = CHUNKABLE_NODES[grammar];
  const chunks: ChunkRecord[] = [];
  const root = tree.rootNode;

  const topLevelNodes: Parser.SyntaxNode[] = [];
  for (let i = 0; i < root.namedChildCount; i++) {
    const child = root.namedChild(i);
    if (child) topLevelNodes.push(child);
  }

  let i = 0;
  while (i < topLevelNodes.length) {
    const node = topLevelNodes[i];

    if (chunkableTypes.has(node.type)) {
      const chunk = nodeToChunk(node, source, file, grammar);
      if (chunk) chunks.push(...maybeSplit(chunk, file));
      i++;
    } else {
      const start = node.startIndex;
      const startLine = node.startPosition.row;
      let endNode = node;
      let combinedSize = node.endIndex - node.startIndex;
      let j = i + 1;
      while (
        j < topLevelNodes.length &&
        !chunkableTypes.has(topLevelNodes[j].type) &&
        combinedSize + (topLevelNodes[j].endIndex - topLevelNodes[j].startIndex) < TARGET_CHUNK_SIZE
      ) {
        endNode = topLevelNodes[j];
        combinedSize = endNode.endIndex - start;
        j++;
      }
      const content = source.slice(start, endNode.endIndex);
      if (content.trim().length >= MIN_CHUNK_SIZE) {
        chunks.push({
          filePath: file.relativePath,
          fileType: 'code',
          language: grammar,
          symbolName: null,
          symbolKind: 'block',
          startLine: startLine + 1,
          endLine: endNode.endPosition.row + 1,
          content,
          contentHash: hashContent(content),
          tokenCount: estimateTokens(content),
        });
      }
      i = j;
    }
  }

  return chunks;
}

function nodeToChunk(
  node: Parser.SyntaxNode,
  source: string,
  file: WalkedFile,
  grammar: string
): ChunkRecord | null {
  const content = source.slice(node.startIndex, node.endIndex);
  if (content.trim().length < MIN_CHUNK_SIZE / 2) return null;

  return {
    filePath: file.relativePath,
    fileType: 'code',
    language: grammar,
    symbolName: extractSymbolName(node),
    symbolKind: nodeTypeToKind(node.type),
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    content,
    contentHash: hashContent(content),
    tokenCount: estimateTokens(content),
  };
}

function extractSymbolName(node: Parser.SyntaxNode): string | null {
  const name = node.childForFieldName('name');
  if (name) return name.text;

  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarator = node.namedChild(0);
    if (declarator) {
      const nameNode = declarator.childForFieldName('name');
      if (nameNode) return nameNode.text;
    }
  }

  if (node.type === 'decorated_definition') {
    const def = node.namedChildren.find(
      (n) => n.type === 'function_definition' || n.type === 'class_definition'
    );
    if (def) return def.childForFieldName('name')?.text ?? null;
  }

  return null;
}

function nodeTypeToKind(type: string): string {
  if (type.includes('function')) return 'function';
  if (type.includes('method')) return 'method';
  if (type.includes('class')) return 'class';
  if (type.includes('interface')) return 'interface';
  if (type.includes('type')) return 'type';
  if (type.includes('enum')) return 'enum';
  return 'block';
}

function maybeSplit(chunk: ChunkRecord, file: WalkedFile): ChunkRecord[] {
  if (chunk.content.length <= MAX_CHUNK_SIZE) return [chunk];

  const lines = chunk.content.split('\n');
  const linesPerSplit = Math.ceil(
    lines.length / Math.ceil(chunk.content.length / TARGET_CHUNK_SIZE)
  );
  const splits: ChunkRecord[] = [];
  for (let i = 0; i < lines.length; i += linesPerSplit) {
    const sub = lines.slice(i, i + linesPerSplit).join('\n');
    if (sub.trim().length < MIN_CHUNK_SIZE) continue;
    splits.push({
      ...chunk,
      symbolName: chunk.symbolName
        ? `${chunk.symbolName} (part ${Math.floor(i / linesPerSplit) + 1})`
        : null,
      startLine: chunk.startLine + i,
      endLine: Math.min(chunk.startLine + i + linesPerSplit - 1, chunk.endLine),
      content: sub,
      contentHash: hashContent(sub),
      tokenCount: estimateTokens(sub),
    });
  }
  return splits;
}

import type Parser from 'web-tree-sitter';
import { getParser, grammarForFile } from './parsers';
import { sqlUnits } from './sql-chunker';
import { buildChunks, partition, type ChunkRecord, type Unit } from './shared';
import type { WalkedFile } from '../walker';

// Chunks shorter than this are merged into a neighbor.
const MIN_CHUNK_SIZE = 200;

const DECLARATIONS = new Set([
  'function_declaration', 'generator_function_declaration', 'function_signature',
  'class_declaration', 'abstract_class_declaration',
  'interface_declaration', 'type_alias_declaration', 'enum_declaration', 'internal_module', 'module',
  'lexical_declaration', 'variable_declaration',
  'function_definition', 'class_definition',
]);

export async function chunkCodeFile(file: WalkedFile, lines: string[]): Promise<ChunkRecord[]> {
  const sql = file.extension === '.sql';
  const grammar = grammarForFile(file.extension);
  // A lone \r must not count as a line break for the parser, or line numbers drift.
  const root = grammar ? await parse(grammar, lines.join('\n').replace(/\r/g, ' ')) : null;

  // No usable tree: the whole file is one unit, which gets split by lines.
  const boundaries = sql ? sqlUnits(lines) : root && root.type !== 'ERROR' ? declarationUnits(root) : [];

  return buildChunks(
    file,
    sql ? 'sql' : grammar,
    lines,
    partition(boundaries, lines.length),
    (a, b) => a.size < MIN_CHUNK_SIZE || b.size < MIN_CHUNK_SIZE,
  );
}

async function parse(grammar: string, source: string): Promise<Parser.SyntaxNode | null> {
  try {
    const parser = await getParser(grammar);
    return parser?.parse(source)?.rootNode ?? null;
  } catch {
    return null; // The caller falls back to line-based chunks.
  }
}

// One unit per top-level node. Nodes sharing a line form one unit, and so do
// comments and the node directly below them.
function declarationUnits(root: Parser.SyntaxNode): Unit[] {
  const units: (Unit & { isComment: boolean })[] = [];

  for (const node of root.namedChildren) {
    const start = node.startPosition.row;
    const end = node.endPosition.row;
    const isComment = node.type === 'comment';
    const names = symbolNames(node).map((name) => ({ name, row: start }));
    const kind = nodeKind(node);
    const last = units[units.length - 1];

    // A comment joins what follows only if it is on its own lines.
    if (last && start <= (last.isComment ? last.end + 1 : last.end)) {
      last.end = Math.max(last.end, end);
      if (last.names.length === 0) last.kind = kind;
      last.names.push(...names);
      last.isComment &&= isComment;
    } else {
      units.push({ start, end, names, kind, isComment });
    }
  }

  return units.map(({ start, end, names, kind }) => ({ start, end, names, kind }));
}

// The node that declares something, looking through export and `declare` wrappers.
function declarationOf(node: Parser.SyntaxNode): Parser.SyntaxNode {
  if (node.type === 'export_statement') {
    const inner = node.childForFieldName('declaration') ?? node.childForFieldName('value');
    return inner ? declarationOf(inner) : node;
  }
  if (node.type === 'ambient_declaration') return node.namedChild(0) ?? node;
  if (node.type === 'decorated_definition') return node.childForFieldName('definition') ?? node;
  return node;
}

function symbolNames(node: Parser.SyntaxNode): string[] {
  const declaration = declarationOf(node);

  if (declaration.type === 'lexical_declaration' || declaration.type === 'variable_declaration') {
    return declaration.namedChildren.flatMap((child) => boundNames(child.childForFieldName('name')));
  }
  if (DECLARATIONS.has(declaration.type)) {
    const name = declaration.childForFieldName('name');
    if (name) return [name.text];
  }
  if (node.type !== 'export_statement') return [];

  // `export { a, b as c }`
  const clause = node.namedChildren.find((child) => child.type === 'export_clause');
  if (clause) {
    return clause.namedChildren.flatMap((specifier) => {
      const name = specifier.childForFieldName('alias') ?? specifier.childForFieldName('name');
      return name ? [name.text] : [];
    });
  }

  // `export default <expression>`
  if (node.children.some((child) => child.type === 'default')) {
    return [declaration.type === 'identifier' ? declaration.text : 'default'];
  }
  return [];
}

// Identifiers bound by a declarator name, including destructuring patterns.
function boundNames(node: Parser.SyntaxNode | null): string[] {
  if (!node) return [];
  if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') return [node.text];
  if (node.type === 'pair_pattern') return boundNames(node.childForFieldName('value'));
  if (node.type === 'assignment_pattern' || node.type === 'object_assignment_pattern') {
    return boundNames(node.childForFieldName('left'));
  }
  return node.namedChildren.flatMap(boundNames);
}

function nodeKind(node: Parser.SyntaxNode): string {
  const { type } = declarationOf(node);
  if (type.includes('function')) return 'function';
  if (type.includes('method')) return 'method';
  if (type.includes('class')) return 'class';
  if (type.includes('interface')) return 'interface';
  if (type.includes('type_alias')) return 'type';
  if (type.includes('enum')) return 'enum';
  return 'block';
}

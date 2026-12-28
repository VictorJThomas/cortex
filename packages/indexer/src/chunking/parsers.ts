import Parser from 'web-tree-sitter';
import * as path from 'path';

let initialized = false;
const languages = new Map<string, Parser.Language>();

const GRAMMARS_DIR = path.join(__dirname, '..', '..', 'grammars');

const GRAMMAR_FILES: Record<string, string> = {
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  python: 'tree-sitter-python.wasm',
};

export async function getParser(language: string): Promise<Parser | null> {
  if (!initialized) {
    await Parser.init({
      locateFile: (file: string) => path.join(GRAMMARS_DIR, file),
    });
    initialized = true;
  }

  const file = GRAMMAR_FILES[language];
  if (!file) return null;

  let lang = languages.get(language);
  if (!lang) {
    lang = await Parser.Language.load(path.join(GRAMMARS_DIR, file));
    languages.set(language, lang);
  }

  const parser = new Parser();
  parser.setLanguage(lang);
  return parser;
}

export function grammarForFile(extension: string): string | null {
  switch (extension) {
    case '.ts': return 'typescript';
    case '.tsx': return 'tsx';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.py': return 'python';
    default: return null;
  }
}

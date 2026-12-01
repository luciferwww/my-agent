import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import TreeSitter, { type Language, type Parser, type Node } from '@vscode/tree-sitter-wasm';

const { Language: TreeLanguage, Parser: TreeParser } = TreeSitter;

const wasmDirectory = dirname(createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm'));
let engine: Promise<void> | undefined;
const languages = new Map<string, Promise<Language>>();

function loadLanguage(name: 'bash' | 'powershell'): Promise<Language> {
  engine ??= TreeParser.init({ locateFile: () => join(wasmDirectory, 'tree-sitter.wasm') });
  let language = languages.get(name);
  if (!language) {
    language = engine.then(() => TreeLanguage.load(join(wasmDirectory, `tree-sitter-${name}.wasm`)));
    languages.set(name, language);
  }
  return language;
}

function commands(root: Node, language: 'bash' | 'powershell'): readonly Node[] {
  if (root.namedChildren.length !== 1) return [];
  const first = root.namedChildren[0];
  if (!first) return [];
  if (language === 'bash') return first.type === 'command' ? [first] : [];
  if (first.type !== 'statement_list' || first.namedChildren.length !== 1) return [];
  const pipeline = first.namedChildren[0];
  if (!pipeline) return [];
  if (pipeline.type !== 'pipeline' || pipeline.namedChildren.length !== 1) return [];
  const chain = pipeline.namedChildren[0];
  if (!chain || chain.type !== 'pipeline_chain') return [];
  const result = chain.namedChildren.filter((node): node is Node => node !== null);
  return result.length === chain.namedChildren.length && result.every(node => node.type === 'command') ? result : [];
}

function matchShape(text: string, language: 'bash' | 'powershell', nodes: readonly Node[]): string | undefined {
  const count = nodes.length;
  const name = nodes[0]?.childForFieldName(language === 'bash' ? 'name' : 'command_name')?.text;
  if (language === 'bash') {
    if (count !== 1) return undefined;
    const args = nodes[0]!.childrenForFieldName('argument');
    if (name === 'printf' && args.length === 2
      && /^printf[ \t]+'%s\\n'[ \t]+'[^']*'$/u.test(text)) return 'Fixed literal output';
    if ((name === 'git' || name === 'node') && args.length === 1 && args[0]?.text === '--version'
      && /^(git|node)[ \t]+--version$/u.test(text)) return 'Trusted program exact version';
    if (name === 'pwd' && args.length === 0 && text === 'pwd') return 'Working directory metadata';
    return undefined;
  }
  if (count === 1) {
    if (name?.toLowerCase() === 'write-output' && /^Write-Output\s+'(?:[^']|'')*'$/iu.test(text)) return 'Fixed literal output';
    if ((name === 'git' || name === 'node') && /^(git|node)\s+--version$/u.test(text)) return 'Trusted program exact version';
    if (name === text && /^Get-(Location|Culture|UICulture|TimeZone)$/iu.test(text)) return 'Environment metadata';
  }
  if (count === 2) {
    const projection = /^Get-(Location|Culture|UICulture|TimeZone)\s*\|\s*Select-Object\s+(?:-Property\s+)?(Path|Name|Id)$/iu.exec(text);
    if (projection) {
      const source = projection[1]!.toLowerCase();
      const property = projection[2]!.toLowerCase();
      if ((source === 'location' && property === 'path')
        || ((source === 'culture' || source === 'uiculture') && property === 'name')
        || (source === 'timezone' && property === 'id')) return 'Fixed metadata projection';
    }
  }
  return undefined;
}

export async function matchExecFastPath(input: {
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
  readonly trustedPrograms: boolean;
  readonly platform?: NodeJS.Platform;
}): Promise<string | undefined> {
  if (!input.trustedPrograms || Object.keys(input.env).length > 0) return undefined;
  let text = input.command.trim();
  let language: 'bash' | 'powershell' = 'bash';
  if ((input.platform ?? process.platform) === 'win32') {
    const wrapper = /^(?:powershell|pwsh) -NoProfile -Command "([^"]*)"$/iu.exec(text);
    if (!wrapper || /[%!^]/u.test(wrapper[1]!)) return undefined;
    text = wrapper[1]!.trim();
    language = 'powershell';
  }
  const grammar = await loadLanguage(language);
  const parser = new TreeParser();
  let tree: ReturnType<Parser['parse']> = null;
  try {
    parser.setLanguage(grammar);
    tree = parser.parse(text);
    if (!tree || tree.rootNode.hasError || tree.rootNode.isMissing) return undefined;
    return matchShape(text, language, commands(tree.rootNode, language));
  } finally {
    tree?.delete();
    parser.delete();
  }
}

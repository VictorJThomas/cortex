import { SKIP, visit } from 'unist-util-visit';
import { parseCitations } from '../../lib/citations';
import { evidenceId } from '../../lib/evidence';

export type MdNode = {
  type: string;
  value?: string;
  children?: MdNode[];
  url?: string;
  data?: { hName?: string; hProperties: { dataCite?: string; className?: string } };
};

const citationLink = (path: string, start: number, end: number, child: MdNode): MdNode => ({
  type: 'link',
  url: '#source',
  data: { hProperties: { dataCite: evidenceId(path, start, end) } },
  children: [child],
});

/** `[path:1-2]` becomes the citation alone. Parentheses are part of the sentence and stay. */
function dropWrappingBrackets(parent: MdNode) {
  parent.children?.forEach((node, i, siblings) => {
    if (!node.data?.hProperties.dataCite) return dropWrappingBrackets(node);
    const before = siblings[i - 1];
    const after = siblings[i + 1];
    if (before?.type === 'text' && after?.type === 'text' && before.value!.endsWith('[') && after.value!.startsWith(']')) {
      before.value = before.value!.slice(0, -1);
      after.value = after.value!.slice(1);
    }
  });
}

/**
 * A citation is drawn as one box, and a line may end just before a box, also after "(".
 * The bracket and its citation get a wrapper that does not break, with room for both.
 */
function keepOpeningBrackets(parent: MdNode) {
  parent.children?.forEach((node, i, siblings) => {
    if (!node.data?.hProperties.dataCite) return keepOpeningBrackets(node);
    const before = siblings[i - 1];
    const bracket = before?.type === 'text' ? /[([]+$/.exec(before.value!)?.[0] : undefined;
    if (!bracket) return;
    before.value = before.value!.slice(0, -bracket.length);
    siblings[i] = {
      type: 'citationGroup',
      data: { hName: 'span', hProperties: { className: 'whitespace-nowrap *:max-w-[calc(100%-1em)] *:whitespace-normal' } },
      children: [{ type: 'text', value: bracket }, node],
    };
  });
}

// Turns every `path/file.ext:line[-line]` into a link the renderer draws as a button.
// Covers text and inline code that is nothing but a citation, not code blocks or existing links.
export function remarkCitations() {
  return (tree: MdNode) => {
    visit(tree as never, ['text', 'inlineCode'], (node: MdNode, index, parent: MdNode | undefined) => {
      if (index == null || !parent || parent.type === 'link') return;
      const value = node.value ?? '';
      const citations = parseCitations(value);
      if (!citations.length) return;

      if (node.type === 'inlineCode') {
        const [c] = citations;
        if (c.text !== value) return;
        parent.children![index] = citationLink(c.path, c.startLine, c.endLine ?? c.startLine, { type: 'text', value });
        return [SKIP, index + 1];
      }
      const children: MdNode[] = [];
      let last = 0;
      for (const { text, index: at, path, startLine, endLine = startLine } of citations) {
        if (at > last) children.push({ type: 'text', value: value.slice(last, at) });
        children.push(citationLink(path, startLine, endLine, { type: 'text', value: text }));
        last = at + text.length;
      }
      if (last < value.length) children.push({ type: 'text', value: value.slice(last) });
      parent.children!.splice(index, 1, ...children);
      return [SKIP, index + children.length];
    });
    dropWrappingBrackets(tree);
    keepOpeningBrackets(tree);
  };
}

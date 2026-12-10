/*
 * Generated blocks inside hand-written documents (#52).
 *
 * A document marks each block it wants filled:
 *
 *   <!-- BEGIN GENERATED: deployed -->
 *   ...whatever the generator wrote last time...
 *   <!-- END GENERATED: deployed -->
 *
 * Everything outside the markers is written by hand and is never touched.
 */

const BEGIN = /<!-- BEGIN GENERATED: ([a-z0-9-]+) -->/g;
const BLOCK = /<!-- BEGIN GENERATED: ([a-z0-9-]+) -->\n[\s\S]*?<!-- END GENERATED: \1 -->/g;

/** The names of the blocks a document asks for, in order. */
export function generatedBlocks(document: string): string[] {
  return [...document.matchAll(BEGIN)].map((match) => match[1] ?? "");
}

/**
 * Replaces the content of every generated block. Fails, without writing anything, if the document
 * and the generator disagree about which blocks exist: a block that silently stayed stale, or
 * silently went missing, would be a document that claims more than was generated.
 */
export function fillGenerated(document: string, blocks: Record<string, string>): string {
  const wanted = generatedBlocks(document);
  const closed = [...document.matchAll(BLOCK)].map((match) => match[1] ?? "");
  const unclosed = wanted.find((name, index) => closed[index] !== name);
  if (unclosed !== undefined)
    throw new Error(`The generated block "${unclosed}" has no matching END marker after it.`);
  const twice = wanted.find((name, index) => wanted.indexOf(name) !== index);
  if (twice !== undefined) throw new Error(`The generated block "${twice}" appears twice.`);
  const unknown = wanted.find((name) => blocks[name] === undefined);
  if (unknown !== undefined)
    throw new Error(`The document asks for a block "${unknown}" that is not generated.`);
  const unused = Object.keys(blocks).find((name) => !wanted.includes(name));
  if (unused !== undefined)
    throw new Error(`The document has no markers for the generated block "${unused}".`);

  return document.replace(BLOCK, (_, name: string) => {
    const content = (blocks[name] ?? "").trim();
    return `<!-- BEGIN GENERATED: ${name} -->\n\n${content}\n\n<!-- END GENERATED: ${name} -->`;
  });
}

/** A value inside a Markdown table cell: one line, with the cell separator escaped. */
export function cell(text: string): string {
  return text.replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
}

/** A Markdown table. Every row must have as many cells as the header. */
export function table(header: string[], rows: string[][]): string {
  for (const row of rows)
    if (row.length !== header.length)
      throw new Error(`A table row has ${row.length} cells; the header has ${header.length}.`);
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

/**
 * Orders text by code unit. Not `localeCompare`: its order depends on the machine's locale, and
 * the documents must come out the same wherever they are generated.
 */
export function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

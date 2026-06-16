/**
 * Pure, network-free helpers for manipulating a ProseMirror/TipTap document
 * tree by node id.
 *
 * A ProseMirror node here is a plain JSON object of the shape produced by
 * Docmost: `{ type, attrs?, content?, text?, marks? }`. Children live in the
 * `content` array; a node carries a stable id in `attrs.id`. Callouts and
 * table cells hold their children in `content` just like any other block, so a
 * single recursive walk reaches them all.
 *
 * Every exported function operates on a DEEP CLONE of the input document and
 * returns the new document. The input doc and any `newNode`/`node` argument are
 * never mutated. All functions are defensively null-safe: missing/!Array
 * `content`, non-object nodes, and absent `attrs` are tolerated.
 */

/** Deep-clone a JSON-serializable value without mutating the original. */
function clone<T>(value: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  // Fallback for environments without structuredClone.
  return JSON.parse(JSON.stringify(value)) as T;
}

/** True if `value` is a non-null object (and not an array). */
function isObject(value: any): value is Record<string, any> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** True if `node` carries the given id in `node.attrs.id`. */
function matchesId(node: any, nodeId: string): boolean {
  return isObject(node) && isObject(node.attrs) && node.attrs.id === nodeId;
}

/**
 * Recursively concatenate all text contained in a node.
 *
 * Text nodes contribute their `text` string; container nodes contribute the
 * joined `blockPlainText` of their `content` children. Returns "" for nullish
 * or non-object inputs.
 */
export function blockPlainText(node: any): string {
  if (!isObject(node)) return "";
  let out = "";
  if (typeof node.text === "string") {
    out += node.text;
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      out += blockPlainText(child);
    }
  }
  return out;
}

/** Truncate `text` to at most `n` chars, appending an ellipsis when cut. */
function truncate(text: string, n: number): string {
  return text.length > n ? text.slice(0, n) + "…" : text;
}

/** One compact outline entry for a single top-level block. */
export interface OutlineEntry {
  index: number;
  type: string | undefined;
  id: string | null;
  firstText: string;
  /** Present for headings only. */
  level?: number | null;
  /** Present for tables only. */
  rows?: number;
  cols?: number;
  header?: string[];
  /** Present for list blocks only (bulletList/orderedList/taskList). */
  items?: number;
}

/**
 * Build a COMPACT outline of the TOP-LEVEL blocks of `doc` (the entries in
 * `doc.content`). Deliberately does NOT recurse into paragraphs, list items, or
 * table cells — compactness is the point; use `getNodeByRef` to drill into a
 * specific block.
 *
 * Each entry carries `{ index, type, id, firstText }`, plus type-specific
 * extras: headings add `level`; tables add `rows`/`cols` and the first row's
 * cell texts as `header`; list blocks (types ending in "List") add `items`.
 * `firstText` is the block's plain text truncated to 100 chars. Null-safe:
 * a missing or non-object doc/content yields `[]`.
 */
export function buildOutline(doc: any): OutlineEntry[] {
  if (!isObject(doc) || !Array.isArray(doc.content)) return [];

  const out: OutlineEntry[] = [];
  for (let i = 0; i < doc.content.length; i++) {
    const block = doc.content[i];
    const type = isObject(block) ? block.type : undefined;
    const entry: OutlineEntry = {
      index: i,
      type,
      id: isObject(block) && isObject(block.attrs) ? block.attrs.id ?? null : null,
      firstText: truncate(blockPlainText(block), 100),
    };

    if (type === "heading") {
      entry.level = isObject(block.attrs) ? block.attrs.level ?? null : null;
    } else if (type === "table") {
      const headerRow = block.content?.[0]?.content ?? [];
      entry.rows = block.content?.length ?? 0;
      entry.cols = block.content?.[0]?.content?.length ?? 0;
      entry.header = headerRow.map((cell: any) =>
        truncate(blockPlainText(cell), 40),
      );
    } else if (typeof type === "string" && type.endsWith("List")) {
      entry.items = block.content?.length ?? 0;
    }

    out.push(entry);
  }
  return out;
}

/**
 * Resolve a single node by reference and return `{ node, path, type }`, or
 * `null` when nothing matches.
 *
 * - `ref` of the form `#<n>` (e.g. `#2`) selects the TOP-LEVEL block at index
 *   `n` in `doc.content`. This is the only way to address table/tableRow/
 *   tableCell nodes, which carry no `attrs.id`.
 * - Otherwise `ref` is treated as a block id: the FIRST node anywhere in the
 *   tree with `attrs.id === ref` is returned.
 *
 * `path` is the array of child indices from the doc root down to the node
 * (so a top-level block is `[index]`). The returned `node` is a DEEP CLONE,
 * so callers can mutate it without touching the input doc. Null-safe.
 */
export function getNodeByRef(
  doc: any,
  ref: string,
): { node: any; path: number[]; type: string | undefined } | null {
  if (!isObject(doc)) return null;

  // "#<n>": index into the top-level content array.
  const indexMatch = typeof ref === "string" ? ref.match(/^#(\d+)$/) : null;
  if (indexMatch) {
    const index = Number(indexMatch[1]);
    const block = Array.isArray(doc.content) ? doc.content[index] : undefined;
    if (!isObject(block)) return null;
    return { node: clone(block), path: [index], type: block.type };
  }

  // Otherwise: depth-first search for the first node with attrs.id === ref.
  const search = (
    node: any,
    trail: number[],
  ): { node: any; path: number[]; type: string } | null => {
    if (!isObject(node)) return null;
    if (Array.isArray(node.content)) {
      for (let i = 0; i < node.content.length; i++) {
        const child = node.content[i];
        const path = [...trail, i];
        if (matchesId(child, ref)) {
          return { node: clone(child), path, type: child.type };
        }
        const hit = search(child, path);
        if (hit != null) return hit;
      }
    }
    return null;
  };

  return search(doc, []);
}

/**
 * Replace EVERY node whose `attrs.id === nodeId` with a deep clone of
 * `newNode`, anywhere in the tree (including inside callouts and table cells).
 *
 * Operates on a clone of `doc`; returns `{ doc, replaced }` where `replaced`
 * is the number of nodes substituted. A fresh clone of `newNode` is used for
 * each match so they do not share references.
 */
export function replaceNodeById(
  doc: any,
  nodeId: string,
  newNode: any,
): { doc: any; replaced: number } {
  const out = clone(doc);
  let replaced = 0;

  // Walk a content array, replacing direct matches and recursing into the
  // (possibly new) children of non-matching nodes.
  const walkContent = (content: any[]): void => {
    for (let i = 0; i < content.length; i++) {
      const child = content[i];
      if (matchesId(child, nodeId)) {
        content[i] = clone(newNode);
        replaced++;
        // Do not recurse into a freshly substituted node.
        continue;
      }
      if (isObject(child) && Array.isArray(child.content)) {
        walkContent(child.content);
      }
    }
  };

  if (isObject(out) && Array.isArray(out.content)) {
    walkContent(out.content);
  }
  return { doc: out, replaced };
}

/**
 * Remove EVERY node whose `attrs.id === nodeId` from its parent `content`
 * array, anywhere in the tree (recursive, including callouts and tables).
 *
 * Operates on a clone of `doc`; returns `{ doc, deleted }` where `deleted` is
 * the number of nodes removed.
 */
export function deleteNodeById(
  doc: any,
  nodeId: string,
): { doc: any; deleted: number } {
  const out = clone(doc);
  let deleted = 0;

  // Filter a content array in place, dropping matches and recursing into the
  // surviving children.
  const walkContent = (content: any[]): any[] => {
    const kept: any[] = [];
    for (const child of content) {
      if (matchesId(child, nodeId)) {
        deleted++;
        continue;
      }
      if (isObject(child) && Array.isArray(child.content)) {
        child.content = walkContent(child.content);
      }
      kept.push(child);
    }
    return kept;
  };

  if (isObject(out) && Array.isArray(out.content)) {
    out.content = walkContent(out.content);
  }
  return { doc: out, deleted };
}

/**
 * Deep-clone `doc` and strip every node/mark attribute whose value is strictly
 * `undefined`, so the result is safe to hand to Yjs (which throws an opaque
 * "Unexpected content type" when asked to store an `undefined` attribute value).
 *
 * Only `undefined` keys are removed; `null`, `false`, `0`, and `""` are all
 * legitimate JSON-storable values and are preserved. Operates on a clone and
 * returns it; the input is never mutated. Defensively null-safe like the rest
 * of the file.
 */
export function sanitizeForYjs(doc: any): any {
  const out = clone(doc);

  // Drop every key whose value is strictly `undefined` from an attrs object.
  const stripUndefined = (attrs: any): void => {
    if (!isObject(attrs)) return;
    for (const key of Object.keys(attrs)) {
      if (attrs[key] === undefined) {
        delete attrs[key];
      }
    }
  };

  const walk = (node: any): void => {
    if (!isObject(node)) return;
    stripUndefined(node.attrs);
    if (Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (isObject(mark)) stripUndefined(mark.attrs);
      }
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        walk(child);
      }
    }
  };

  walk(out);
  return out;
}

/**
 * Diagnostics helper: walk the tree and return a human-readable path string for
 * the FIRST attribute value (in any `node.attrs` or `mark.attrs`) that Yjs
 * cannot store — i.e. `undefined`, a `function`, a `symbol`, or a `bigint`
 * (e.g. `content[3].content[0].attrs.indent (undefined)`). Returns `null` when
 * every attribute is storable. Null-safe.
 */
export function findUnstorableAttr(doc: any): string | null {
  const isUnstorable = (value: any): string | null => {
    if (value === undefined) return "undefined";
    const t = typeof value;
    if (t === "function") return "function";
    if (t === "symbol") return "symbol";
    if (t === "bigint") return "bigint";
    return null;
  };

  // Check an attrs object; return the offending sub-path or null.
  const checkAttrs = (attrs: any, basePath: string): string | null => {
    if (!isObject(attrs)) return null;
    for (const key of Object.keys(attrs)) {
      const kind = isUnstorable(attrs[key]);
      if (kind != null) return `${basePath}.${key} (${kind})`;
    }
    return null;
  };

  const walk = (node: any, path: string): string | null => {
    if (!isObject(node)) return null;
    const attrHit = checkAttrs(node.attrs, `${path}.attrs`);
    if (attrHit != null) return attrHit;
    if (Array.isArray(node.marks)) {
      for (let i = 0; i < node.marks.length; i++) {
        const markHit = checkAttrs(
          node.marks[i]?.attrs,
          `${path}.marks[${i}].attrs`,
        );
        if (markHit != null) return markHit;
      }
    }
    if (Array.isArray(node.content)) {
      for (let i = 0; i < node.content.length; i++) {
        const childHit = walk(node.content[i], `${path}.content[${i}]`);
        if (childHit != null) return childHit;
      }
    }
    return null;
  };

  // The root doc node carries no useful index, so start the path at "doc".
  if (!isObject(doc)) return null;
  const attrHit = checkAttrs(doc.attrs, "attrs");
  if (attrHit != null) return attrHit;
  if (Array.isArray(doc.content)) {
    for (let i = 0; i < doc.content.length; i++) {
      const childHit = walk(doc.content[i], `content[${i}]`);
      if (childHit != null) return childHit;
    }
  }
  return null;
}

/**
 * Table structural node types and the container each must live directly inside.
 * Used by `insertNodeRelative` to splice rows/cells into the correct ancestor
 * rather than blindly into the anchor's direct parent (which would corrupt the
 * table's nesting).
 */
const STRUCTURAL_TYPES = new Set(["tableRow", "tableCell", "tableHeader"]);
const REQUIRED_CONTAINER: Record<string, string> = {
  tableRow: "table",
  tableCell: "tableRow",
  tableHeader: "tableRow",
};

/**
 * Locate an anchor and return its ancestor chain (from `doc` down to and
 * including the matched node). Each chain entry is `{ node, index }` where
 * `index` is the node's position inside its parent's `content` array (the root
 * doc has index -1). Returns `null` when the anchor cannot be resolved.
 */
function findAnchorChain(
  doc: any,
  opts: InsertOptions,
): { node: any; index: number }[] | null {
  if (!isObject(doc)) return null;

  // DFS by id anywhere in the tree, accumulating the path.
  if (opts.anchorNodeId != null) {
    const targetId = opts.anchorNodeId;
    const search = (
      node: any,
      index: number,
      trail: { node: any; index: number }[],
    ): { node: any; index: number }[] | null => {
      if (!isObject(node)) return null;
      const here = [...trail, { node, index }];
      if (matchesId(node, targetId)) return here;
      if (Array.isArray(node.content)) {
        for (let i = 0; i < node.content.length; i++) {
          const hit = search(node.content[i], i, here);
          if (hit != null) return hit;
        }
      }
      return null;
    };
    return search(doc, -1, []);
  }

  // By text: only top-level blocks are scanned (same rule as the JSON path).
  if (opts.anchorText != null && Array.isArray(doc.content)) {
    for (let i = 0; i < doc.content.length; i++) {
      if (blockPlainText(doc.content[i]).includes(opts.anchorText)) {
        return [
          { node: doc, index: -1 },
          { node: doc.content[i], index: i },
        ];
      }
    }
  }

  return null;
}

/** Options controlling where `insertNodeRelative` places the new node. */
export interface InsertOptions {
  position: "before" | "after" | "append";
  /** Resolve the anchor by node id anywhere in the tree (preferred). */
  anchorNodeId?: string;
  /** Fallback: first TOP-LEVEL block whose plain text includes this string. */
  anchorText?: string;
}

/**
 * Insert a deep clone of `node` relative to an anchor.
 *
 * - position "append": push the node onto the top-level `doc.content`.
 * - position "before"/"after": locate the anchor and splice the node into the
 *   anchor's parent `content` array immediately before / after it.
 *
 * Anchor resolution for before/after:
 *   - if `anchorNodeId` is given, find the node with `attrs.id === anchorNodeId`
 *     anywhere in the tree (recursive);
 *   - otherwise, if `anchorText` is given, scan only TOP-LEVEL `doc.content`
 *     blocks and pick the first whose `blockPlainText` includes `anchorText`.
 *
 * Operates on a clone of `doc`; returns `{ doc, inserted }`. `inserted` is
 * false when the anchor could not be resolved (the doc is returned unchanged
 * apart from being cloned).
 */
export function insertNodeRelative(
  doc: any,
  node: any,
  opts: InsertOptions,
): { doc: any; inserted: boolean } {
  const out = clone(doc);
  const fresh = clone(node);

  // Defensive: stay null-safe like the other exports — a missing opts means
  // there is nothing actionable to do.
  if (!isObject(opts)) return { doc: out, inserted: false };

  const isStructural = isObject(node) && STRUCTURAL_TYPES.has(node.type);

  // "append": top-level push.
  if (opts.position === "append") {
    // Structural table nodes (tableRow/tableCell/tableHeader) cannot live at the
    // top level — appending one would produce invalid nesting.
    if (isStructural) {
      throw new Error(
        `insert_node: cannot append a ${node.type} at the top level; use ` +
          `position before/after with an anchor inside the target table`,
      );
    }
    if (isObject(out)) {
      if (!Array.isArray(out.content)) out.content = [];
      out.content.push(fresh);
      return { doc: out, inserted: true };
    }
    return { doc: out, inserted: false };
  }

  const offset = opts.position === "after" ? 1 : 0;

  // Structural insert (before/after a tableRow/tableCell/tableHeader): splice
  // into the nearest enclosing table/tableRow rather than the anchor's direct
  // parent, so the row/cell lands at the correct level of the table.
  if (isStructural) {
    const containerType = REQUIRED_CONTAINER[node.type];
    const chain = findAnchorChain(out, opts);
    // Anchor not resolved at all — keep the existing "anchor not found" path.
    if (chain == null) return { doc: out, inserted: false };

    // Find the DEEPEST ancestor (including the anchor itself) of the required
    // container type.
    let containerIdx = -1;
    for (let i = chain.length - 1; i >= 0; i--) {
      if (isObject(chain[i].node) && chain[i].node.type === containerType) {
        containerIdx = i;
        break;
      }
    }

    if (containerIdx === -1) {
      throw new Error(
        `insert_node: cannot insert a ${node.type} here — the anchor is not ` +
          `inside a ${containerType}. Anchor on a cell's text or a block id ` +
          `that lives inside the target table.`,
      );
    }

    const container = chain[containerIdx].node;
    if (!Array.isArray(container.content)) container.content = [];

    if (containerIdx === chain.length - 1) {
      // The matched container IS the anchor node itself (e.g. anchorText
      // resolved to the table block): append/prepend within it.
      const at = opts.position === "after" ? container.content.length : 0;
      container.content.splice(at, 0, fresh);
    } else {
      // The immediate child on the path leading to the anchor is the row/cell
      // to splice next to.
      const enclosingChildIndex = chain[containerIdx + 1].index;
      container.content.splice(enclosingChildIndex + offset, 0, fresh);
    }
    return { doc: out, inserted: true };
  }

  // Resolve by id anywhere in the tree: splice into the parent content array.
  if (opts.anchorNodeId != null) {
    let inserted = false;
    const walkContent = (content: any[]): void => {
      for (let i = 0; i < content.length; i++) {
        const child = content[i];
        if (matchesId(child, opts.anchorNodeId as string)) {
          content.splice(i + offset, 0, fresh);
          inserted = true;
          return;
        }
        if (isObject(child) && Array.isArray(child.content)) {
          walkContent(child.content);
          if (inserted) return;
        }
      }
    };
    if (isObject(out) && Array.isArray(out.content)) {
      walkContent(out.content);
    }
    return { doc: out, inserted };
  }

  // Resolve by text: only top-level doc.content blocks are scanned.
  if (opts.anchorText != null && isObject(out) && Array.isArray(out.content)) {
    for (let i = 0; i < out.content.length; i++) {
      if (blockPlainText(out.content[i]).includes(opts.anchorText)) {
        out.content.splice(i + offset, 0, fresh);
        return { doc: out, inserted: true };
      }
    }
  }

  return { doc: out, inserted: false };
}

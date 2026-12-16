// Three-way merge for text (Markdown) files.
// Rules (Kuo-approved):
// - Both sides only appended at the end -> concatenate appends in push
//   order (remote was pushed first, local second): abc + def.
// - Edits in different line ranges -> auto-merge.
// - Edits overlapping the same lines -> null (caller makes conflict copy).
// Binary files never reach here.

export function isTextPath(path: string): boolean {
  return /\.(md|markdown|txt|json|csv|ya?ml|toml|ini|canvas)$/i.test(path);
}

interface LineEdit {
  start: number; // first changed line in base
  end: number; // one past last changed line in base
  replacement: string[];
}

function diffLines(base: string[], other: string[]): LineEdit {
  let start = 0;
  while (
    start < base.length &&
    start < other.length &&
    base[start] === other[start]
  )
    start++;
  let baseEnd = base.length;
  let otherEnd = other.length;
  while (
    baseEnd > start &&
    otherEnd > start &&
    base[baseEnd - 1] === other[otherEnd - 1]
  ) {
    baseEnd--;
    otherEnd--;
  }
  return { start, end: baseEnd, replacement: other.slice(start, otherEnd) };
}

export function threeWayMerge(
  base: string,
  local: string,
  remote: string,
): string | null {
  if (local === remote) return local;
  if (local === base) return remote;
  if (remote === base) return local;

  // Append-only on both sides: remote pushed first, local second.
  if (local.startsWith(base) && remote.startsWith(base)) {
    return base + remote.slice(base.length) + local.slice(base.length);
  }
  // Prepend-only on both sides: keep both, remote first.
  if (local.endsWith(base) && remote.endsWith(base) && base.length > 0) {
    return (
      remote.slice(0, remote.length - base.length) +
      local.slice(0, local.length - base.length) +
      base
    );
  }

  const baseLines = base.split("\n");
  const localEdit = diffLines(baseLines, local.split("\n"));
  const remoteEdit = diffLines(baseLines, remote.split("\n"));

  const overlaps =
    localEdit.start < remoteEdit.end && remoteEdit.start < localEdit.end;
  const sameInsertionPoint =
    localEdit.start === localEdit.end &&
    remoteEdit.start === remoteEdit.end &&
    localEdit.start === remoteEdit.start;
  if (overlaps || sameInsertionPoint) {
    // Identical overlapping change is fine.
    if (
      localEdit.start === remoteEdit.start &&
      localEdit.end === remoteEdit.end &&
      localEdit.replacement.join("\n") === remoteEdit.replacement.join("\n")
    )
      return local;
    return null;
  }

  // Apply the later edit first so earlier indices stay valid.
  const edits = [localEdit, remoteEdit].sort((a, b) => b.start - a.start);
  const out = [...baseLines];
  for (const e of edits) out.splice(e.start, e.end - e.start, ...e.replacement);
  return out.join("\n");
}

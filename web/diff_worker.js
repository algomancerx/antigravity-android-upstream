/**
 * Web Worker for computing line-level diff statistics.
 *
 * Receives messages of the shape:
 *   { id: string, original: string, modified: string }
 *
 * Posts back messages of the shape:
 *   { id: string, additions: number, deletions: number }
 *   OR
 *   { id: string, error: string }
 *
 * The `id` field allows the caller to multiplex many concurrent requests
 * through a single worker instance.
 *
 * This file is intentionally self-contained (no imports) so it can be served
 * as a plain static asset.
 */

/**
 * Splits content into lines with the trailing '\n' kept attached to each line
 * (jsdiff `diffLines` tokenization). A trailing newline therefore does NOT
 * produce a phantom empty last line, and a missing trailing newline makes the
 * last line a distinct token (so 'a' vs 'a\n' counts as +1/-1, like git).
 *
 * @param {string} content
 * @returns {string[]}
 */
function splitLines(content) {
  if (content === '') return [];
  const parts = content.split('\n');
  const lines = [];
  for (let i = 0; i < parts.length - 1; i++) {
    lines.push(parts[i] + '\n');
  }
  const last = parts[parts.length - 1];
  if (last !== '') {
    lines.push(last);
  }
  return lines;
}

/**
 * Computes line-level diff statistics between two strings.
 * This is a minimal implementation that uses the LCS (Longest Common
 * Subsequence) length to derive the number of added and deleted lines.
 *
 * @param {string} original
 * @param {string} modified
 * @returns {{ additions: number, deletions: number }}
 */
function computeDiffStats(original, modified) {
  if (original === modified) {
    return {additions: 0, deletions: 0};
  }

  const originalLines = splitLines(original);
  const modifiedLines = splitLines(modified);

  const mInitial = originalLines.length;
  const nInitial = modifiedLines.length;

  // 1. Prefix Trimming: Skip identical leading lines
  let start = 0;
  while (
    start < mInitial &&
    start < nInitial &&
    originalLines[start] === modifiedLines[start]
  ) {
    start++;
  }

  // 2. Suffix Trimming: Skip identical trailing lines
  let mEnd = mInitial - 1;
  let nEnd = nInitial - 1;
  while (
    mEnd >= start &&
    nEnd >= start &&
    originalLines[mEnd] === modifiedLines[nEnd]
  ) {
    mEnd--;
    nEnd--;
  }

  const M = mEnd - start + 1;
  const N = nEnd - start + 1;

  // If either trimmed window is empty, the remainder is purely additions or deletions
  if (M === 0) {
    return {additions: N, deletions: 0};
  }
  if (N === 0) {
    return {additions: 0, deletions: M};
  }

  // 3. Myers' Diff Algorithm O(ND) on the remaining window
  // We only need the current diagonal frontier V, avoiding history allocation.
  const MAX = M + N;
  const V = new Int32Array(2 * MAX + 1);
  V[MAX + 1] = 0;

  for (let d = 0; d <= MAX; d++) {
    for (let k = -d; k <= d; k += 2) {
      const index = k + MAX;
      let x;

      // Decide whether to move down (insertion) or right (deletion)
      if (k === -d || (k !== d && V[index - 1] < V[index + 1])) {
        x = V[index + 1];
      } else {
        x = V[index - 1] + 1;
      }
      let y = x - k;

      // Follow diagonals (matching lines)
      while (
        x < M &&
        y < N &&
        originalLines[start + x] === modifiedLines[start + y]
      ) {
        x++;
        y++;
      }

      V[index] = x;

      // Check if we've reached the end of the trimmed window
      if (x >= M && y >= N) {
        // d is the total number of differences (additions + deletions)
        // delta is the net change in line count (additions - deletions)
        const delta = N - M;
        const additions = (d + delta) / 2;
        const deletions = (d - delta) / 2;
        return {additions, deletions};
      }
    }
  }

  return {additions: 0, deletions: 0};
}

function computeDiffArrays(oldArr, newArr, ignoreWhitespace) {
  const mInitial = oldArr.length;
  const nInitial = newArr.length;

  // Comparison arrays: normalized copies when ignoring whitespace (git diff -w
  // semantics). Output values are always sliced from the original arrays.
  const cmpOld =
      ignoreWhitespace ? oldArr.map((s) => s.replace(/\s+/g, '')) : oldArr;
  const cmpNew =
      ignoreWhitespace ? newArr.map((s) => s.replace(/\s+/g, '')) : newArr;

  // 1. Prefix Trimming
  let start = 0;
  while (start < mInitial && start < nInitial &&
         cmpOld[start] === cmpNew[start]) {
    start++;
  }

  // 2. Suffix Trimming
  let mEnd = mInitial - 1;
  let nEnd = nInitial - 1;
  while (mEnd >= start && nEnd >= start && cmpOld[mEnd] === cmpNew[nEnd]) {
    mEnd--;
    nEnd--;
  }

  const M = mEnd - start + 1;
  const N = nEnd - start + 1;

  const result = [];

  // Add prefix as common
  if (start > 0) {
    result.push({value: newArr.slice(0, start), count: start});
  }

  if (M === 0 && N > 0) {
    // Pure additions
    result.push({value: newArr.slice(start, start + N), count: N, added: true});
  } else if (N === 0 && M > 0) {
    // Pure deletions
    result.push(
        {value: oldArr.slice(start, start + M), count: M, removed: true});
  } else if (M > 0 && N > 0) {
    // Run Myers' on the trimmed middle
    const middleDiff =
        myersDiff(cmpOld.slice(start, mEnd + 1), cmpNew.slice(start, nEnd + 1));
    // Map middleDiff indices back and add to result
    for (let i = 0; i < middleDiff.length; i++) {
      const change = middleDiff[i];
      if (change.type === 'common') {
        result.push({
          value: newArr.slice(
              change.startNew + start, change.startNew + start + change.count),
          count: change.count
        });
      } else if (change.type === 'add') {
        result.push({
          value: newArr.slice(
              change.startNew + start, change.startNew + start + change.count),
          count: change.count,
          added: true
        });
      } else if (change.type === 'remove') {
        result.push({
          value: oldArr.slice(
              change.startOld + start, change.startOld + start + change.count),
          count: change.count,
          removed: true
        });
      }
    }
  }

  // Add suffix as common
  const suffixCount = mInitial - (mEnd + 1);
  if (suffixCount > 0) {
    result.push({value: newArr.slice(nEnd + 1), count: suffixCount});
  }

  return result;
}

function myersDiff(oldArr, newArr) {
  const M = oldArr.length;
  const N = newArr.length;
  const changes = [];

  if (M === 0 && N === 0) {
    return changes;
  }
  if (M === 0) {
    changes.push({type: 'add', startNew: 0, count: N});
    return changes;
  }
  if (N === 0) {
    changes.push({type: 'remove', startOld: 0, count: M});
    return changes;
  }

  // Two reusable frontier buffers for linear-space divide-and-conquer (O(M+N) space).
  const maxD = Math.ceil((M + N) / 2) + 1;
  const offset = maxD + 1;
  const vf = new Int32Array(2 * offset + 1);
  const vb = new Int32Array(2 * offset + 1);

  myersConquer(oldArr, newArr, 0, M, 0, N, vf, vb, offset, changes);
  return changes;
}

function appendChange(changes, type, startOld, startNew, count) {
  if (count <= 0) return;
  const last = changes.length > 0 ? changes[changes.length - 1] : null;
  if (last && last.type === type) {
    if (type === 'common' &&
        last.startOld + last.count === startOld &&
        last.startNew + last.count === startNew) {
      last.count += count;
      return;
    }
    if (type === 'add' && last.startNew + last.count === startNew) {
      last.count += count;
      return;
    }
    if (type === 'remove' && last.startOld + last.count === startOld) {
      last.count += count;
      return;
    }
  }
  if (type === 'common') {
    changes.push({type: 'common', startOld, startNew, count});
  } else if (type === 'add') {
    changes.push({type: 'add', startNew, count});
  } else {
    changes.push({type: 'remove', startOld, count});
  }
}

function findMiddleSnake(oldArr, newArr, oldStart, oldEnd, newStart, newEnd, vf, vb, offset) {
  const M = oldEnd - oldStart;
  const N = newEnd - newStart;
  const delta = M - N;
  const odd = (delta & 1) !== 0;
  const maxD = Math.ceil((M + N) / 2);

  vf[offset + 1] = 0;
  vb[offset + 1] = 0;

  for (let d = 0; d <= maxD; d++) {
    // Forward pass (from (0, 0) toward (M, N))
    for (let k = -d; k <= d; k += 2) {
      const idx = k + offset;
      let x;
      if (k === -d || (k !== d && vf[idx - 1] < vf[idx + 1])) {
        x = vf[idx + 1];
      } else {
        x = vf[idx - 1] + 1;
      }
      let y = x - k;
      const startX = x;
      const startY = y;

      while (x < M && y < N && oldArr[oldStart + x] === newArr[newStart + y]) {
        x++;
        y++;
      }

      vf[idx] = x;

      if (odd) {
        const c = delta - k;
        if (c >= -(d - 1) && c <= d - 1 && x + vb[c + offset] >= M) {
          return {
            startOld: oldStart + startX,
            startNew: newStart + startY,
            endOld: oldStart + x,
            endNew: newStart + y,
          };
        }
      }
    }

    // Reverse pass (from (M, N) toward (0, 0))
    for (let c = -d; c <= d; c += 2) {
      const idx = c + offset;
      let xRev;
      if (c === -d || (c !== d && vb[idx - 1] < vb[idx + 1])) {
        xRev = vb[idx + 1];
      } else {
        xRev = vb[idx - 1] + 1;
      }
      let yRev = xRev - c;
      const startXRev = xRev;
      const startYRev = yRev;

      while (xRev < M && yRev < N &&
             oldArr[oldStart + M - 1 - xRev] === newArr[newStart + N - 1 - yRev]) {
        xRev++;
        yRev++;
      }

      vb[idx] = xRev;

      if (!odd) {
        const k = delta - c;
        if (k >= -d && k <= d && vf[k + offset] + xRev >= M) {
          return {
            startOld: oldStart + M - xRev,
            startNew: newStart + N - yRev,
            endOld: oldStart + M - startXRev,
            endNew: newStart + N - startYRev,
          };
        }
      }
    }
  }

  // Unreachable for valid inputs; fallback split at start
  return {
    startOld: oldStart,
    startNew: newStart,
    endOld: oldStart,
    endNew: newStart,
  };
}

function myersConquer(oldArr, newArr, oldStart, oldEnd, newStart, newEnd, vf, vb, offset, changes) {
  // Trim common prefix
  let prefixLen = 0;
  while (oldStart + prefixLen < oldEnd &&
         newStart + prefixLen < newEnd &&
         oldArr[oldStart + prefixLen] === newArr[newStart + prefixLen]) {
    prefixLen++;
  }
  if (prefixLen > 0) {
    appendChange(changes, 'common', oldStart, newStart, prefixLen);
    oldStart += prefixLen;
    newStart += prefixLen;
  }

  // Trim common suffix
  let suffixLen = 0;
  while (oldEnd - suffixLen > oldStart &&
         newEnd - suffixLen > newStart &&
         oldArr[oldEnd - 1 - suffixLen] === newArr[newEnd - 1 - suffixLen]) {
    suffixLen++;
  }
  if (suffixLen > 0) {
    oldEnd -= suffixLen;
    newEnd -= suffixLen;
  }

  const M = oldEnd - oldStart;
  const N = newEnd - newStart;

  if (M === 0 && N > 0) {
    appendChange(changes, 'add', oldStart, newStart, N);
  } else if (N === 0 && M > 0) {
    appendChange(changes, 'remove', oldStart, newStart, M);
  } else if (M > 0 && N > 0) {
    const snake = findMiddleSnake(oldArr, newArr, oldStart, oldEnd, newStart, newEnd, vf, vb, offset);
    myersConquer(oldArr, newArr, oldStart, snake.startOld, newStart, snake.startNew, vf, vb, offset, changes);
    const snakeLen = snake.endOld - snake.startOld;
    if (snakeLen > 0) {
      appendChange(changes, 'common', snake.startOld, snake.startNew, snakeLen);
    }
    myersConquer(oldArr, newArr, snake.endOld, oldEnd, snake.endNew, newEnd, vf, vb, offset, changes);
  }

  if (suffixLen > 0) {
    appendChange(changes, 'common', oldEnd, newEnd, suffixLen);
  }
}

self.onmessage = function(event) {
  const {id, type, original, modified, oldArr, newArr, ignoreWhitespace} =
      event.data;
  try {
    if (type === 'diffArrays' || (oldArr && newArr)) {
      const result = computeDiffArrays(oldArr, newArr, ignoreWhitespace);
      self.postMessage({
        id,
        type: 'diffArrays',
        changes: result,
      });
    } else if (
        type === 'diffStats' ||
        (original !== undefined && modified !== undefined)) {
      const result = computeDiffStats(original, modified);
      self.postMessage({
        id,
        type: 'diffStats',
        additions: result.additions,
        deletions: result.deletions,
      });
    } else {
      throw new Error(`Unknown or incomplete message type: ${type}`);
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error(`[DiffWorker] Error in job ${id}:`, errorMsg);
    self.postMessage({
      id,
      error: errorMsg,
    });
  }
};

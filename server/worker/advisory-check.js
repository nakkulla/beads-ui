/**
 * Checks that ordinary edits to an instruction text trip by themselves: its
 * size and its wording. A miss leaves one warning line for the verification
 * summary and blocks nothing. A condition that holds a guard, a permission or a
 * contract value stays a plain assertion.
 *
 * The text before ` — ` names the advisory, so checks that miss for the same
 * reason share one name.
 */

/**
 * @param {string} item
 * @param {number} size
 * @param {number} limit
 * @param {(line:string)=>void} [print]
 */
export function adviseSize(item, size, limit, print = console.log) {
  if (size >= limit) {
    print(`warning: advisory: ${item} — ${size} is not under ${limit}`);
  }
}

/**
 * @param {string} item
 * @param {()=>void} check - Assertions about wording only.
 * @param {(line:string)=>void} [print]
 */
export function adviseWording(item, check, print = console.log) {
  try {
    check();
  } catch (error) {
    const [reason] = String(
      error instanceof Error ? error.message : error
    ).split('\n');
    print(`warning: advisory: ${item} — ${reason.slice(0, 200)}`);
  }
}

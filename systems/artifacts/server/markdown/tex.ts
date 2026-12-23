/**
 * LaTeX as every export reads it, so a formula looks the same in all of them.
 *
 * `\color{red}{x}` is meant as "x in red": people write it as they write `\textcolor`. LaTeX itself reads `\color` as
 * a switch that colours all that comes after it, so before a group it is read as `\textcolor`; `\color{red} x + y`
 * stays the switch it is.
 */
export function readTex(tex: string): string {
  return tex.replace(/\\color(\s*\{[^{}]*\}\s*)(?=\{)/g, '\\textcolor$1');
}

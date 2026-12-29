/**
 * workflow-command: GitHub Actions workflow command lines. The message and every property are escaped, so text
 * that came from a pull request stays inside its one line and cannot start a second command.
 */
export const workflowEscape = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const propertyEscape = (s: string) => workflowEscape(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** One `::warning` line, which GitHub shows on the run and, with a file, beside that line of the diff. It never fails the step. */
export function warningAnnotation(title: string, message: string, at?: { file: string; line: number }): string {
  const where = at ? `file=${propertyEscape(at.file)},line=${at.line},` : '';
  return `::warning ${where}title=${propertyEscape(title)}::${workflowEscape(message)}`;
}

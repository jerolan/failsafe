// Group identity uses the stored, space-separated tokens. Only change display.
export function displaySQL(text: string) {
  return text.replaceAll(" ,", ",").replaceAll("( ", "(").replaceAll(" )", ")")
    .replace(/\b(count|sum|min|max|avg|coalesce|lower|upper) \(/gi, "$1(");
}

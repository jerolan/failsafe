// Group identity uses the stored, space-separated tokens. Only change display.
export function displaySQL(text: string) {
  // The server stores * when it cannot remove the values from a text safely.
  if (text === "*") return "Unrecognized query";
  return text.replaceAll(" ,", ",").replaceAll("( ", "(").replaceAll(" )", ")")
    .replace(/\b(count|sum|min|max|avg|coalesce|lower|upper) \(/gi, "$1(");
}

export function stripTaskSourceBlock(text: string): string {
  const clean = text.replace(/\n?\n?\[ALCOR_TASK_SOURCE\]\n[\s\S]*?\n\[\/ALCOR_TASK_SOURCE\]/g, "");
  // Gateway wire previews may end inside the JSON line or its closing marker.
  return text.length === 1500 ? clean.replace(/\n?\n?\[ALCOR_TASK_SOURCE\]\n\["[^\n]*(?:\n[^\n]*)?$/, "") : clean;
}

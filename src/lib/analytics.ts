export const analyticsKey = "anyps5-web-analytics";

export function analyticsEnabled(): boolean {
  try {
    return localStorage.getItem(analyticsKey) === "yes";
  } catch {
    return false;
  }
}

export function canMeasure(path: string, search: string): boolean {
  return !search && ["/", "/download", "/progress", "/community", "/updates"].includes(path);
}

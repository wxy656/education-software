export function debugLog(event: string, details: object) {
  if (localStorage.getItem('shuati-debug') === '1') {
    console.info(`[刷题] ${event}`, details);
  }
}

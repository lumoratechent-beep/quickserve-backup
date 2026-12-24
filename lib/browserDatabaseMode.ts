declare const __QS_TEST_TABLES__: boolean;
export const testTables = typeof __QS_TEST_TABLES__ !== 'undefined' && __QS_TEST_TABLES__;

export function cacheKey(key: string): string {
  return testTables ? 'test_' + key : key;
}

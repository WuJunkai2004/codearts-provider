/** Build-time stand-in for `src/dsh/index.ts` when DSH's schema dep is absent. */
export function apply(): never {
  throw new Error(
    "opencode-codearts-provider: built without @deepseek-ai/schemastery, so the DSH half is not included",
  );
}

export const Config = undefined;

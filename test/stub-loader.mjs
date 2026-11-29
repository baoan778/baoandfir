// ESM resolve hook: map @deepseek-ai/dsh-tools to the local identity stub so
// the tool bodies can be tested without a DSH installation.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') {
    return { url: new URL('./stub-dsh-tools.js', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

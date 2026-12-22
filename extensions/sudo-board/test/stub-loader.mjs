export async function resolve(specifier, context, nextResolve) {
    if (specifier === "@github/copilot-sdk/extension") {
        return { url: new URL("./stub-sdk.mjs", import.meta.url).href, shortCircuit: true };
    }
    if (specifier === "node:fs/promises" && context.parentURL?.endsWith("/extension.mjs")) {
        return { url: new URL("./stub-fs-promises.mjs", import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
}

export async function resolve(specifier, context, nextResolve) {
    if (specifier === "@github/copilot-sdk/extension") {
        return { url: new URL("./stub-sdk.mjs", import.meta.url).href, shortCircuit: true };
    }
    if (specifier === "node:fs/promises" && context.parentURL?.endsWith("/extension.mjs")) {
        return { url: new URL("./stub-fs-promises.mjs", import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
}

// Exercise the real queues and SSE handlers without exposing test APIs at runtime.
export async function load(url, context, nextLoad) {
    const result = await nextLoad(url, context);
    if (url === new URL("../extension.mjs", import.meta.url).href) {
        const source = typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
        return { ...result, source: source + "\nexport { writeJsonAtomically, saveNow, emptyBoard, serveBoard, broadcast, keepAlive, disconnectAllClients, clients };" };
    }
    return result;
}

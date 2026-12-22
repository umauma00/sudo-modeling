// Lets tests deterministically pause or inspect extension.mjs file I/O without adding
// test hooks to extension.mjs itself. Passes straight through unless a test sets hooks.
import * as realFs from "node:fs/promises";

const wrap =
    (name) =>
    (...args) => {
        const hook = globalThis.__sudoBoardTestFs?.[name];
        if (hook) return hook(realFs[name], ...args);
        return realFs[name](...args);
    };

export const mkdir = wrap("mkdir");
export const readFile = wrap("readFile");
export const realpath = wrap("realpath");
export const rename = wrap("rename");
export const stat = wrap("stat");
export const writeFile = wrap("writeFile");
export const unlink = wrap("unlink");

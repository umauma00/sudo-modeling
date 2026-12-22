// Minimal stand-in for the parts of the Copilot SDK that a canvas extension uses.
// delayMs and failWith let a test hold a send open, or make it fail.
export function createCanvas(definition) {
    return definition;
}

export async function joinSession({ canvases }) {
    const handlers = new Map();
    const session = {
        canvases,
        sent: [],
        calls: 0,
        rejectOptions: false,
        delayMs: 0,
        failWith: null,
        onSend: null,
        async send(message) {
            session.calls += 1;
            if (session.onSend) await session.onSend(message);
            if (session.delayMs) await new Promise((resolve) => setTimeout(resolve, session.delayMs));
            if (session.failWith) throw new Error(session.failWith);
            if (session.rejectOptions && Object.keys(message).length > 1) throw new Error("unknown option");
            session.sent.push(message);
        },
        on(event, handler) {
            handlers.set(event, handler);
        },
        emit(event, data) {
            handlers.get(event)?.(data);
        },
        async log() {},
    };
    globalThis.__sudoBoardTestSession = session;
    return session;
}

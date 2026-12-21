// node --experimental-strip-types --test tests/image-stream.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { getObjectStream } from "../src/lib/minio.ts";

async function setup(t, respond) {
    const keys = [];
    const server = createServer((req, res) => {
        const key = new URL(req.url, "http://localhost").pathname.split("/").pop();
        keys.push(key);
        respond(key, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    process.env.MINIO_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
    process.env.MINIO_ACCESS_KEY = "test";
    process.env.MINIO_SECRET_KEY = "test";
    const controller = new AbortController();
    const opts = { bucket: "images", key: "original", thumbnailKey: "thumb", signal: controller.signal };
    return { keys, opts, controller };
}

test("thumbnail hit never opens the original", async t => {
    const { opts, keys } = await setup(t, (key, res) => res.end(key));
    const obj = await getObjectStream(opts);
    assert.equal(obj.isThumbnail, true);
    assert.equal(await new Response(obj.stream).text(), "thumb");
    assert.deepEqual(keys, ["thumb"]);
});

test("only a missing thumbnail falls back to the original", async t => {
    const { opts, keys } = await setup(t, (key, res) => {
        if (key === "thumb") res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
        else res.end(key);
    });
    const obj = await getObjectStream(opts);
    assert.equal(obj.isThumbnail, false);
    assert.equal(await new Response(obj.stream).text(), "original");
    assert.deepEqual(keys, ["thumb", "original"]);
});

test("permission errors do not fall back", async t => {
    const { opts, keys } = await setup(t, (_, res) => {
        res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
    });
    await assert.rejects(getObjectStream(opts), { name: "AccessDenied" });
    assert.deepEqual(keys, ["thumb"]);
});

for (const mode of ["abort before headers", "abort during read", "cancel reader"]) {
    test(mode, { timeout: 5000 }, async t => {
        const { opts, keys, controller } = await setup(t, (_, res) => {
            res.on("close", closed);
            if (mode === "abort before headers") controller.abort();
            else res.write("first chunk");
        });
        let closed;
        const disconnected = new Promise(resolve => { closed = resolve; });
        if (mode === "abort before headers") {
            await assert.rejects(getObjectStream(opts), { name: "AbortError" });
        } else {
            const obj = await getObjectStream(opts);
            const reader = obj.stream.getReader();
            await reader.read();
            const pending = reader.read();
            if (mode === "cancel reader") {
                await reader.cancel();
                assert.equal((await pending).done, true);
            } else {
                controller.abort();
                await assert.rejects(pending, { name: "AbortError" });
            }
        }
        await disconnected;
        assert.deepEqual(keys, ["thumb"]);
    });
}

test("missing original returns null without retries", async t => {
    const { opts, keys } = await setup(t, (_, res) => {
        res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
    });
    assert.equal(await getObjectStream({ ...opts, thumbnailKey: undefined }), null);
    assert.deepEqual(keys, ["original"]);
});

test("interrupted upstream errors the response without opening another object", async t => {
    let source;
    const { opts, keys } = await setup(t, (_, res) => {
        source = res;
        res.write("first chunk");
    });
    const obj = await getObjectStream(opts);
    const reader = obj.stream.getReader();
    await reader.read();
    source.destroy();
    await assert.rejects(reader.read());
    assert.deepEqual(keys, ["thumb"]);
});

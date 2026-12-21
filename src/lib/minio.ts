import {
    S3Client,
    DeleteObjectCommand,
    GetObjectCommand,
    NoSuchKey,
    PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Readable } from "node:stream";

function required(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing env var: ${name}`);
    return v;
}

export function getMinioClient() {
    const endpoint = required("MINIO_ENDPOINT");
    const accessKeyId = required("MINIO_ACCESS_KEY");
    const secretAccessKey = required("MINIO_SECRET_KEY");

    return new S3Client({
        region: "us-east-1",
        endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
    });
}

// Pull one chunk at a time. Cancellation can race with a pending iterator read.
function responseStream(body: Readable, signal: AbortSignal, client: S3Client) {
    const iterator = body[Symbol.asyncIterator]();
    let closed = false;
    function close() {
        if (closed) return;
        closed = true;
        signal.removeEventListener("abort", abort);
        body.removeListener("error", fail);
        body.destroy();
        client.destroy();
    }
    function fail(error: unknown) {
        if (closed) return;
        close();
        controller.error(error);
    }
    function abort() {
        fail(signal.reason);
    }

    let controller: ReadableStreamDefaultController<Uint8Array>;
    return new ReadableStream<Uint8Array>({
        start(target) {
            controller = target;
            body.once("error", fail);
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
        },
        async pull(target) {
            try {
                const { done, value } = await iterator.next();
                if (closed) return;
                if (done) {
                    close();
                    target.close();
                } else {
                    target.enqueue(value);
                }
            } catch (error) {
                fail(error);
            }
        },
        cancel: close,
    });
}

export async function getObjectStream(opts: {
    bucket: string;
    key: string;
    thumbnailKey?: string;
    signal: AbortSignal;
}) {
    const { bucket, key, thumbnailKey, signal } = opts;
    signal.throwIfAborted();
    const client = getMinioClient();
    const keys = thumbnailKey ? [thumbnailKey, key] : [key];

    // The SDK handles transient retries. Only a missing thumbnail warrants another key.
    try {
        for (const candidate of keys) {
            signal.throwIfAborted();
            const command = new GetObjectCommand({ Bucket: bucket, Key: candidate });
            try {
                const res = await client.send(command, { abortSignal: signal });
                if (!(res.Body instanceof Readable)) throw new Error("Missing MinIO response stream");
                return {
                    stream: responseStream(res.Body, signal, client),
                    isThumbnail: candidate === thumbnailKey,
                    contentType: res.ContentType,
                    contentLength: res.ContentLength,
                    etag: res.ETag,
                };
            } catch (error) {
                signal.throwIfAborted();
                if (!(error instanceof NoSuchKey)) throw error;
            }
        }
        client.destroy();
        return null;
    } catch (error) {
        client.destroy();
        throw error;
    }
}

export async function putObject(opts: {
    bucket: string;
    key: string;
    body: Uint8Array;
    contentType?: string;
}) {
    const client = getMinioClient();
    const command = new PutObjectCommand({
        Bucket: opts.bucket,
        Key: opts.key,
        Body: opts.body,
        ContentType: opts.contentType,
    });
    await client.send(command);
}

export async function presignGetObject(opts: {
    bucket: string;
    key: string;
    expiresInSeconds?: number;
}) {
    const client = getMinioClient();
    const command = new GetObjectCommand({ Bucket: opts.bucket, Key: opts.key });
    return getSignedUrl(client, command, { expiresIn: opts.expiresInSeconds ?? 900 });
}

export async function presignPutObject(opts: {
    bucket: string;
    key: string;
    contentType?: string;
    expiresInSeconds?: number;
}) {
    const client = getMinioClient();
    const command = new PutObjectCommand({
        Bucket: opts.bucket,
        Key: opts.key,
        ContentType: opts.contentType,
    });
    return getSignedUrl(client, command, { expiresIn: opts.expiresInSeconds ?? 900 });
}

export async function deleteObject(opts: { bucket: string; key: string }) {
    const client = getMinioClient();
    const command = new DeleteObjectCommand({ Bucket: opts.bucket, Key: opts.key });
    await client.send(command);
}

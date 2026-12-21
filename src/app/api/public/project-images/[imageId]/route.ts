import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getObjectStream } from "@/lib/minio";

const PUBLIC_THUMB_WIDTHS = [480, 720, 960, 1280, 1600, 1920];
const PUBLIC_RATIO = 10 / 16;

function parsePositiveInt(value: string | null) {
    if (!value) return null;
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n;
}

function clamp(n: number, min: number, max: number) {
    return Math.max(min, Math.min(max, n));
}

function closestWidth(requested: number, allowed: number[]) {
    return allowed.reduce((prev, curr) =>
        Math.abs(curr - requested) < Math.abs(prev - requested) ? curr : prev
    );
}

function thumbKey(objectKey: string, preset: string) {
    return `${objectKey}__thumb_${preset}.webp`;
}

export async function GET(
    req: Request,
    { params }: { params: Promise<{ imageId: string }> }
) {
    const { imageId } = await params;
    const bucket = process.env.MINIO_BUCKET;
    if (!bucket) {
        return NextResponse.json(
            { ok: false, error: "MINIO_BUCKET is not configured" },
            { status: 500 }
        );
    }

    try {
        const image = await prisma.projectImage.findUnique({
            where: { id: imageId },
            select: {
                objectKey: true,
                contentType: true,
                project: { select: { published: true } },
            },
        });
        if (!image) return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
        if (!image.project.published) return NextResponse.json({ ok: false, error: "Not published" }, { status: 404 });

        const url = new URL(req.url);
        const requestedWidth = parsePositiveInt(url.searchParams.get("w"));
        const requestedHeight = parsePositiveInt(url.searchParams.get("h"));
        let thumbnailKey: string | undefined;

        if (requestedWidth || requestedHeight) {
            const width = clamp(requestedWidth ?? requestedHeight ?? 720, 120, 2048);
            const normalizedWidth = closestWidth(width, PUBLIC_THUMB_WIDTHS);
            const preset = requestedHeight
                ? `16x10_w${normalizedWidth}`
                : `w${normalizedWidth}`;
            thumbnailKey = thumbKey(image.objectKey, preset);
        }

        const obj = await getObjectStream({
            bucket,
            key: image.objectKey,
            thumbnailKey,
            signal: req.signal,
        });
        if (!obj) return NextResponse.json({ ok: false, error: "Object missing" }, { status: 404 });

        const res = new NextResponse(obj.stream, {
            status: 200,
            headers: {
                "Content-Type": obj.isThumbnail ? "image/webp" : image.contentType || obj.contentType || "application/octet-stream",
                "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
            },
        });
        if (typeof obj.contentLength === "number") {
            res.headers.set("Content-Length", String(obj.contentLength));
        }
        if (obj.etag) res.headers.set("ETag", String(obj.etag));
        return res;
    } catch (e) {
        if (req.signal.aborted) return new NextResponse(null, { status: 499 });
        console.error("Image fetch error:", imageId, e);
        return NextResponse.json({ ok: false, error: "Failed to load" }, { status: 500 });
    }
}

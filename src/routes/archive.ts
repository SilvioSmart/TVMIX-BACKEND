import { Router } from "express";
import {
  ListObjectsV2Command,
  ListPartsCommand,
  HeadObjectCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import type { MediaUploadSession } from "@prisma/client";
import { z } from "zod";
import { prisma as db } from "../lib/prisma.js";
import {
  r2,
  r2Config,
  r2Key,
  objectKeyFromPublicUrl,
  isOriginalObjectKey,
} from "../lib/r2.js";

const router = Router();
const root = r2Key("");
const hls = r2Key("hls/");
const technical = (key: string) =>
  key.startsWith(hls) || /\.m3u8(?:\/|$)/i.test(key);
type Summary = { master: string; status: string; thumbnail: string | null };
const table = db.archiveEntry;

async function inspect(u: MediaUploadSession) {
  const params = {
    Bucket: r2Config.bucket,
    Key: u.objectKey,
    UploadId: u.multipartUploadId,
  };
  const parts: { partNumber: number; etag: string; size: number }[] = [];
  let marker: string | undefined;
  try {
    do {
      const page = await r2.send(
        new ListPartsCommand({ ...params, PartNumberMarker: marker }),
      );
      for (const p of page.Parts ?? []) {
        if (!p.PartNumber || !p.ETag || !p.Size)
          throw new Error("Parte non valida");
        if (
          p.PartNumber <= u.totalParts &&
          p.Size ===
            Math.min(
              u.partSize,
              Number(u.size) - (p.PartNumber - 1) * u.partSize,
            )
        )
          parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size });
      }
      marker = page.NextPartNumberMarker;
    } while (marker);
    return { active: true, parts };
  } catch (e) {
    if (e instanceof Error && e.name === "NoSuchUpload")
      return { active: false, parts: [] };
    throw e;
  }
}

router.post("/session", async (req, res) => {
  const parsed = z
    .object({
      id: z.string().uuid(),
      updatedAt: z.string().datetime(),
      op: z.enum(["close", "abort", "resume", "restart"]),
    })
    .safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ error: "Sessione non valida" });
  const { id, updatedAt, op } = parsed.data;
  const conflict = () =>
    res
      .status(409)
      .json({ error: "Stato cambiato. Aggiorna la lista e riprova." });
  try {
    const where = {
      id,
      updatedAt: new Date(updatedAt),
      status: { in: ["IN_PROGRESS", "FAILED"] as ("IN_PROGRESS" | "FAILED")[] },
    };
    const u = await db.mediaUploadSession.findFirst({ where });
    if (!u) return conflict();
    const scope = isOriginalObjectKey(u.objectKey)
      ? "video"
      : u.objectKey.startsWith(r2Key("news/tg9_video/"))
        ? "tg9_video"
        : null;
    if (!scope) return res.status(400).json({ error: "Percorso non gestito" });
    const { active, parts } = await inspect(u);
    if (active !== (op === "resume" || op === "abort")) return conflict();
    const params = { Bucket: r2Config.bucket, Key: u.objectKey };
    if (op === "abort" || op === "close") {
      if (active)
        await r2.send(
          new AbortMultipartUploadCommand({
            ...params,
            UploadId: u.multipartUploadId,
          }),
        );
      const result = await db.mediaUploadSession.updateMany({
        where,
        data: { status: "ABORTED", abortedAt: new Date(), uploadedParts: [] },
      });
      return result.count ? res.json({ ok: true }) : conflict();
    }
    try {
      await r2.send(new HeadObjectCommand(params));
      return res
        .status(409)
        .json({ error: "File già esistente. Sovrascrittura bloccata." });
    } catch (e) {
      if (!(e instanceof Error && e.name === "NotFound")) throw e;
    }
    const changed = await db.mediaUploadSession.updateMany({
      where,
      data: {
        status: active ? "IN_PROGRESS" : "FAILED",
        uploadedParts: parts,
        error: null,
      },
    });
    if (!changed.count) return conflict();
    return res.json({
      scope,
      session: { ...u, size: Number(u.size), uploadedParts: parts },
    });
  } catch {
    return res.status(502).json({
      error: "Verifica R2 non riuscita. Aggiorna prima di riprovare.",
    });
  }
});

// Never enumerate individual HLS segments. Only index master playlists.
async function scan() {
  const prior = new Map(
    (await table.findMany({ where: { canonical: { not: null } } })).map((e) => [
      e.key,
      e,
    ]),
  );
  const seen = new Set<string>();
  const qualities = new Map<string, Set<string>>();
  const prefixes = [root];
  for (const Prefix of prefixes) {
    let token: string | undefined;
    do {
      const page = await r2.send(
        new ListObjectsV2Command({
          Bucket: r2Config.bucket,
          Prefix,
          Delimiter: "/",
          ContinuationToken: token,
        }),
      );
      for (const dir of page.CommonPrefixes ?? []) {
        if (dir.Prefix && Prefix.startsWith(hls) && Prefix !== hls) {
          const quality = dir.Prefix.slice(Prefix.length, -1);
          if (/^\d+p$/i.test(quality)) {
            const master = Prefix + "master.m3u8";
            if (!qualities.has(master)) qualities.set(master, new Set());
            qualities.get(master)!.add(quality);
          }
        }
        if (dir.Prefix && (!Prefix.startsWith(hls) || Prefix === hls))
          prefixes.push(dir.Prefix);
      }
      const fresh = [];
      for (const item of page.Contents ?? []) {
        const key = item.Key;
        if (
          !key ||
          key.endsWith("/") ||
          (key.startsWith(hls) && !key.endsWith("/master.m3u8"))
        )
          continue;
        seen.add(key);
        const old = prior.get(key);
        const meta = {
          etag: item.ETag ?? null,
          bytes: BigInt(item.Size ?? 0),
          modified: item.LastModified,
        };
        if (!old)
          fresh.push({
            key,
            canonical: key,
            folder: Prefix.slice(root.length, -1),
            name: key.slice(Prefix.length),
            ...meta,
          });
        else if (
          old.etag !== meta.etag ||
          old.modified?.getTime() !== meta.modified?.getTime()
        ) {
          await table.updateMany({
            where: { key },
            data: { ...meta, trash: false },
          });
        }
      }
      if (fresh.length)
        await table.createMany({ data: fresh, skipDuplicates: true });
      token = page.NextContinuationToken;
    } while (token);
  }
  return { seen, qualities };
}
let pending: ReturnType<typeof scan> | undefined;
let expires = 0;
function inventory() {
  if (!pending || Date.now() > expires) {
    expires = Infinity;
    pending = scan()
      .finally(() => {
        expires = Date.now() + 30000;
      })
      .catch((err) => {
        pending = undefined;
        throw err;
      });
  }
  return pending;
}

async function references(summaries?: Map<string, Summary>) {
  const refs = new Map<string, string[]>();
  function link(label: string, ...values: (string | null)[]) {
    for (const value of values) {
      if (!value) continue;
      let key = value;
      if (/^https?:/.test(value)) {
        try {
          key = objectKeyFromPublicUrl(value.split(/[?#]/)[0]) ?? "";
        } catch {
          continue;
        }
      }
      if (key && key.startsWith(root))
        refs.set(key, [...new Set([...(refs.get(key) ?? []), label])]);
    }
  }
  for (const v of await db.video.findMany({
    select: {
      id: true,
      processingStatus: true,
      title: true,
      published: true,
      sourceObjectKey: true,
      convertedObjectKey: true,
      thumbnailUrl: true,
      hlsUrl: true,
    },
  })) {
    if (summaries && v.sourceObjectKey) {
      let master = hls + v.id + "/master.m3u8";
      try {
        const key = objectKeyFromPublicUrl(v.hlsUrl?.split(/[?#]/)[0]);
        if (key?.startsWith(hls)) master = key;
        else if (v.convertedObjectKey?.startsWith(hls))
          master = v.convertedObjectKey;
      } catch {
        /* Mantieni il percorso standard del worker. */
      }
      summaries.set(v.sourceObjectKey, {
        master,
        status: v.processingStatus,
        thumbnail: v.thumbnailUrl,
      });
    }
    link(
      (v.published ? "Pubblicato: " : "Libreria: ") + v.title,
      v.sourceObjectKey,
      v.convertedObjectKey,
      v.thumbnailUrl,
      v.hlsUrl,
    );
  }
  for (const n of await db.noticeArticle.findMany())
    link("9notice: " + n.title, n.imageObjectKey, n.imageUrl);
  for (const t of await db.tg9Video.findMany())
    link(
      "TG9: " + t.title,
      t.videoObjectKey,
      t.videoUrl,
      t.posterUrl,
      t.subtitlesUrl,
    );
  for (const s of await db.homepageCarouselSlide.findMany())
    link("Carousel", s.imageUrl);
  for (const s of await db.liveStream.findMany())
    link("Live: " + s.name, s.posterUrl, s.hlsUrl);
  for (const s of await db.staticPageContent.findMany())
    link(s.title, s.heroImageUrl);
  for (const s of await db.liveEpgItem.findMany()) link("EPG", s.thumbnailUrl);
  for (const b of await db.appearanceBrandSettings.findMany())
    link(
      "Brand",
      b.logoUrl,
      b.faviconUrl,
      b.defaultSignalUrl,
      b.defaultThumbnailUrl,
      b.logoObjectKey,
      b.faviconObjectKey,
      b.defaultSignalObjectKey,
      b.defaultThumbnailObjectKey,
    );
  return refs;
}

router.get("/", async (_req, res) => {
  try {
    const summaries = new Map<string, Summary>();
    const [{ seen, qualities }, refs, uploads] = await Promise.all([
      inventory(),
      references(summaries),
      db.mediaUploadSession.findMany({
        where: { status: { in: ["IN_PROGRESS", "FAILED"] } },
      }),
    ]);
    function summaryFor(info?: Summary) {
      if (!info) return null;
      const available = seen.has(info.master);
      return {
        status: info.status,
        thumbnail: info.thumbnail,
        available,
        qualities: available
          ? [...(qualities.get(info.master) ?? [])].sort(
              (a, b) => parseInt(b) - parseInt(a),
            )
          : [],
      };
    }
    const rows = (await table.findMany()).map((e) => ({
      ...e,
      bytes: Number(e.bytes),
      refs: refs.get(e.key) ?? [],
      missing: !e.directory && !seen.has(e.key),
      locked: technical(e.key),
      media: summaryFor(summaries.get(e.key)),
      original: isOriginalObjectKey(e.key),
      url:
        r2Config.publicUrl +
        "/" +
        e.key.split("/").map(encodeURIComponent).join("/"),
    }));
    res.set("Cache-Control", "no-store").json({
      rows,
      uploads: await Promise.all(
        uploads.map(async (u) => {
          const state = await inspect(u).catch(() => null);
          return {
            id: u.id,
            fileName: u.fileName,
            objectKey: u.objectKey,
            status: u.status,
            updatedAt: u.updatedAt,
            size: Number(u.size),
            total: u.totalParts,
            active: state?.active ?? null,
            count: state?.parts.length ?? 0,
          };
        }),
      ),
      absent: [...refs].filter(
        ([key]) =>
          !seen.has(key) &&
          (!key.startsWith(hls) || key.endsWith("/master.m3u8")),
      ),
    });
  } catch {
    res
      .status(503)
      .json({ error: "Sincronizzazione non completata. Riprova." });
  }
});

const part = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^/\\\x00-\x1f]+$/)
  .refine((s) => s !== "." && s !== "..");
const action = z.object({
  op: z.enum(["mkdir", "move", "rename", "copy", "trash", "restore"]),
  ids: z.array(z.string().uuid()).max(100),
  folder: z
    .string()
    .max(800)
    .refine((p) => !p || p.split("/").every((x) => part.safeParse(x).success)),
  name: part.optional(),
});
router.post("/", async (req, res) => {
  const parsed = action.safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ error: "Nome o selezione non validi" });
  const { op, ids, folder, name } = parsed.data;
  if (
    ((op === "mkdir" || op === "rename") && !name) ||
    (op === "rename" && ids.length !== 1) ||
    (/^(mkdir|move|copy)$/.test(op) &&
      /^hls(\/|$)/i.test(folder + "/" + (op === "mkdir" ? name : "")))
  )
    return res
      .status(400)
      .json({ error: "Percorso protetto o nome non valido" });
  try {
    if (op === "mkdir") {
      const path = folder ? folder + "/" + name : name!;
      await table.create({
        data: {
          key: "",
          canonical: "dir:" + path,
          folder,
          name: name!,
          directory: true,
        },
      });
    } else {
      const rows = await table.findMany({ where: { id: { in: ids } } });
      if (
        !rows.length ||
        rows.length !== ids.length ||
        rows.some(
          (e) =>
            e.directory || technical(e.key) || e.trash !== (op === "restore"),
        )
      )
        return res
          .status(409)
          .json({ error: "Selezione non valida o protetta" });
      if (op === "trash") {
        const refs = await references();
        if (rows.some((e) => refs.has(e.key)))
          return res
            .status(409)
            .json({ error: "File in uso: cestino bloccato" });
      }
      if (op === "copy")
        await table.createMany({
          data: rows.map((e) => ({
            key: e.key,
            name: e.name,
            folder,
            bytes: e.bytes,
            modified: e.modified,
            etag: e.etag,
          })),
        });
      else
        await table.updateMany({
          where: { id: { in: ids } },
          data:
            op === "rename"
              ? { name }
              : op === "move"
                ? { folder }
                : { trash: op === "trash" },
        });
    }
    res.json({ ok: true });
  } catch {
    res.status(409).json({
      error: "Operazione non riuscita. Controlla eventuali cartelle duplicate.",
    });
  }
});
export default router;

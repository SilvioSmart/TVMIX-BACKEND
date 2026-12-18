import { Router } from "express";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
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
const table = db.archiveEntry;

// Never enumerate individual HLS segments. Only index master playlists.
async function scan() {
  const prior = new Map(
    (await table.findMany({ where: { canonical: { not: null } } })).map((e) => [
      e.key,
      e,
    ]),
  );
  const seen = new Set<string>();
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
  return seen;
}
let pending: Promise<Set<string>> | undefined;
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

async function references() {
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
      title: true,
      published: true,
      sourceObjectKey: true,
      convertedObjectKey: true,
      thumbnailUrl: true,
      hlsUrl: true,
    },
  }))
    link(
      (v.published ? "Pubblicato: " : "Libreria: ") + v.title,
      v.sourceObjectKey,
      v.convertedObjectKey,
      v.thumbnailUrl,
      v.hlsUrl,
    );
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
    const [seen, refs, uploads] = await Promise.all([
      inventory(),
      references(),
      db.mediaUploadSession.findMany({
        where: { status: { in: ["IN_PROGRESS", "FAILED"] } },
        select: { objectKey: true, status: true, updatedAt: true, size: true },
      }),
    ]);
    const rows = (await table.findMany()).map((e) => ({
      ...e,
      bytes: Number(e.bytes),
      refs: refs.get(e.key) ?? [],
      missing: !e.directory && !seen.has(e.key),
      locked: e.key.startsWith(hls),
      original: isOriginalObjectKey(e.key),
      url:
        r2Config.publicUrl +
        "/" +
        e.key.split("/").map(encodeURIComponent).join("/"),
    }));
    res
      .set("Cache-Control", "no-store")
      .json({
        rows,
        uploads: uploads.map((u) => ({ ...u, size: Number(u.size) })),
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
            e.directory ||
            e.key.startsWith(hls) ||
            e.trash !== (op === "restore"),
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
    res
      .status(409)
      .json({
        error:
          "Operazione non riuscita. Controlla eventuali cartelle duplicate.",
      });
  }
});
export default router;

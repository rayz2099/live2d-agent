import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateLegacyOwnership } from "../src/auth/migration";
import { SessionStore } from "../src/session/store";

describe("存量单用户数据迁移", () => {
  test("幂等为缺失 owner 的活跃会话、回收站项目与非示例素材补齐默认归属人 ray，且不覆盖已有 owner", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-migrate-"));
    try {
      const store = new SessionStore(join(dataDir, "sessions"));
      const legacyActive = await store.create("旧活跃项目", new Blob(["psd"]), "legacy.psd");
      const aliceActive = await store.create("Alice 项目", new Blob(["psd"]), "alice.psd", "psd", undefined, {
        owner: "alice",
      });
      const legacyTrash = await store.create("旧回收站项目", new Blob(["psd"]), "trash.psd");
      await store.trash(legacyTrash.id);

      const libDir = join(dataDir, "library");
      await mkdir(libDir, { recursive: true });
      const catalogPath = join(libDir, "catalog.json");
      await Bun.write(
        catalogPath,
        JSON.stringify(
          {
            version: 1,
            assets: [
              {
                asset: { id: "ex-1", name: "示例", kind: "psd", entry: "a.psd", folder: "/ex", issues: [], supported: true, example: true },
                files: ["a.psd"],
              },
              {
                asset: { id: "user-1", name: "旧上传", kind: "psd", entry: "u.psd", folder: "/up1", issues: [], supported: true },
                files: ["u.psd"],
              },
              {
                asset: { id: "user-2", name: "Alice 上传", kind: "psd", entry: "a2.psd", folder: "/up2", issues: [], supported: true, owner: "alice" },
                files: ["a2.psd"],
              },
            ],
          },
          null,
          2,
        ),
      );

      const first = await migrateLegacyOwnership(dataDir, "ray");
      expect(first).toEqual({
        activeSessionsMigrated: 1,
        trashedSessionsMigrated: 1,
        libraryAssetsMigrated: 1,
      });

      expect((await store.get(legacyActive.id)).owner).toBe("ray");
      expect((await store.get(aliceActive.id)).owner).toBe("alice");
      expect((await store.getTrashed(legacyTrash.id)).owner).toBe("ray");

      const catalogAfter = JSON.parse(await Bun.file(catalogPath).text()) as {
        assets: Array<{ asset: { id: string; owner?: string } }>;
      };
      expect(catalogAfter.assets.find((a) => a.asset.id === "ex-1")?.asset.owner).toBeUndefined();
      expect(catalogAfter.assets.find((a) => a.asset.id === "user-1")?.asset.owner).toBe("ray");
      expect(catalogAfter.assets.find((a) => a.asset.id === "user-2")?.asset.owner).toBe("alice");

      // 第二次执行应完全幂等，迁移数全为 0
      const second = await migrateLegacyOwnership(dataDir, "ray");
      expect(second).toEqual({
        activeSessionsMigrated: 0,
        trashedSessionsMigrated: 0,
        libraryAssetsMigrated: 0,
      });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

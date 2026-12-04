import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  beijingDay,
  estimateRefills,
  getCheckinState,
  runCheckin,
  setAccountCheckin,
  setProviderCheckin,
} from "../lib/checkin.mjs";

function makeTempConfigDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-crp-checkin-"));
}

test("beijingDay formats UTC+8 date cleanly", () => {
  const utc = new Date("2026-12-03T16:30:00Z"); // 2026-12-04 00:30 UTC+8
  assert.equal(beijingDay(utc), "2026-12-04");
});

test("estimateRefills computes positive usage drop and ignores incomplete history", () => {
  const now = new Date(2026, 11, 4, 12, 0, 0);
  const today = "2026-12-04";
  const yesterday = "2026-12-03";
  const got = estimateRefills(
    {
      "codearts-plugin|u1|总积分": { since: yesterday, days: { [yesterday]: 80, [today]: 20 } },
      "qoder|u1|C": { since: yesterday, days: { [today]: 10 } },
      "zcode|u1|C": { since: today, days: { [yesterday]: 40, [today]: 5 } },
    },
    now,
  );
  assert.deepEqual(got, { "codearts-plugin": 60 });
});

test("getCheckinState aggregates providers, accounts, today ledgers, and toggles", () => {
  const dir = makeTempConfigDir();
  try {
    const now = new Date("2026-12-04T04:00:00Z");
    fs.writeFileSync(
      path.join(dir, "plugins.json"),
      JSON.stringify({
        plugins: [
          { spec: "pkg-codearts" },
          { spec: "pkg-off", off: true },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "plugin-providers.json"),
      JSON.stringify([
        {
          id: "codearts",
          name: "CodeArts",
          checkin: true,
          spec: "pkg-codearts",
          accounts: [
            { key: "codearts", accountId: "alice" },
            { key: "codearts#2", accountId: "bob" },
          ],
        },
        {
          id: "meoo",
          name: "Meoo",
          checkin: true,
          spec: "pkg-codearts",
          accounts: [{ key: "meoo", accountId: "1984" }],
        },
        {
          id: "disabled-vendor",
          name: "Disabled",
          checkin: true,
          spec: "pkg-off",
          accounts: [{ key: "disabled-vendor", accountId: "x" }],
        },
      ]),
    );
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({
        pluginCheckins: { codearts: true, meoo: false },
        checkinOff: ["codearts|codearts#2"],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "plugin-checkin.json"),
      JSON.stringify({
        "codearts|codearts": { day: "2026-12-04", outcome: "claimed", credit: 100 },
        "meoo|meoo": { day: "2026-12-04", outcome: "done" },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "credits-daily.json"),
      JSON.stringify({
        "meoo-plugin|1984|total": { since: "2026-12-03", days: { "2026-12-03": 50, "2026-12-04": 10 } },
      }),
    );

    const state = getCheckinState({ configDir: dir, now });
    assert.equal(state.providers.length, 2);
    assert.deepEqual(state.providers.map((p) => p.id), ["codearts", "meoo"]);
    assert.equal(state.providers[0].on, true);
    assert.equal(state.providers[1].on, false);

    assert.equal(state.accounts.length, 3);
    assert.equal(state.accounts.find((a) => a.key === "codearts|codearts").on, true);
    assert.equal(state.accounts.find((a) => a.key === "codearts|codearts#2").on, false);
    assert.equal(state.credits["codearts|codearts"], 100);
    assert.equal(state.dailyCredits["codearts|codearts"], 100);
    assert.equal(state.credits["meoo|meoo"], 100);
    assert.equal(state.dailyCredits["meoo|meoo"], undefined);
    assert.equal(state.creditEstimate["meoo|meoo"], 40);

    const afterProv = setProviderCheckin({ configDir: dir, provider: "meoo", on: true });
    assert.equal(afterProv.providers.find((p) => p.id === "meoo").on, true);

    const afterAcct = setAccountCheckin({ configDir: dir, key: "codearts|codearts#2", on: true });
    assert.equal(afterAcct.accounts.find((a) => a.key === "codearts|codearts#2").on, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runCheckin parses stdout JSON even when CLI exits non-zero", async () => {
  const dir = makeTempConfigDir();
  try {
    fs.writeFileSync(path.join(dir, "plugin-providers.json"), "[]");
    fs.writeFileSync(path.join(dir, "settings.json"), "{}");
    const mockExec = (_bin, args, opts, cb) => {
      assert.deepEqual(args, ["accounts", "checkin", "--json"]);
      assert.equal(opts.env.MAGPIE_CRP_CHILD, "1");
      const err = new Error("exit 1");
      cb(err, JSON.stringify([{ by: "plugin:codearts", outcome: "claimed", credit: 100 }]), "");
    };
    const res = await runCheckin({ configDir: dir, cliPath: "/fake/magpie", execImpl: mockExec });
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].credit, 100);
    assert.ok(res.state.refreshedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

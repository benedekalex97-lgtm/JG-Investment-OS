"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState, type MouseEvent } from "react";
import { DataGate } from "@/components/common";
import { TaskRow } from "@/components/tasks";
import { Card, EmptyState, LinkButton, PageHeader } from "@/components/ui/primitives";
import { useCrmData } from "@/data/store";
import { DAILY_FILTERS, dailyTasks, type DailyFilter } from "@/domain/logic";
import type { DataSnapshot } from "@/domain/types";
import { cn } from "@/lib/cn";

type Scope = "mine" | "team";

const EMPTY: Record<DailyFilter, string> = {
  overdue: "Nincs lejárt feladat.",
  today: "Mára nincs esedékes feladat.",
  next7: "A következő 7 napra nincs esedékes feladat.",
  later: "A következő 7 napon túl nincs esedékes feladat.",
  nodue: "Nincs határidő nélküli nyitott feladat.",
  all: "Nincs nyitott feladat.",
};

/**
 * v1.7 (UX-02): a nézet (saját / csapat) és a határidőszűrő az URL-ben él (`?nezet=csapat&szuro=kesobb`), így az ügyfél megnyitása,
 * a Vissza és az oldalfrissítés után ugyanaz a lista látszik. Az URL-be csak ez a két, személyes adatot nem tartalmazó kulcs kerül.
 */
const FILTER_SLUGS: Record<DailyFilter, string> = { overdue: "lejart", today: "ma", next7: "7-nap", later: "kesobb", nodue: "hatarido-nelkul", all: "osszes" };
const SLUG_FILTERS = Object.fromEntries(Object.entries(FILTER_SLUGS).map(([k, v]) => [v, k])) as Record<string, DailyFilter>;
const TEAM_SLUG = "csapat";

function writeUrl(next: { scope: Scope; filter: DailyFilter | null }) {
  const url = new URL(window.location.href);
  if (next.scope === "team") url.searchParams.set("nezet", TEAM_SLUG);
  else url.searchParams.delete("nezet");
  if (next.filter) url.searchParams.set("szuro", FILTER_SLUGS[next.filter]);
  else url.searchParams.delete("szuro");
  // replaceState: a szűrőváltás nem új előzménybejegyzés (a Vissza gomb az előző oldalra visz, nem az előző szűrőre).
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}

/**
 * v1.7 (UX-02): melyik feladatsorról ment el a munkatárs (ügyfél vagy feladat megnyitása). Csak memóriában, a böngészőfülön belüli
 * navigációra (sem URL-be, sem böngészőtárolóba nem kerül); a Vissza gombbal visszatérve a fókusz erre a sorra - ha már nincs a
 * listán, az eredeti helyén következő sorra - kerül. Más úton (menüből) érkezve nem mozdítjuk a fókuszt.
 */
let anchor: { taskId: string; index: number; popped: boolean } | null = null;
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    if (anchor) anchor.popped = true;
  });
}
function setAnchor(taskId: string, index: number) {
  anchor = { taskId, index, popped: false };
}
/** A megjegyzett sor, ha a Vissza gombbal érkeztünk; mindenképp törli (egyszer használatos). */
function takeAnchor() {
  const a = anchor;
  anchor = null;
  return a?.popped ? a : null;
}

const TOGGLE = "inline-flex min-h-11 items-center gap-2 rounded-md px-3 text-sm font-medium ring-1 transition-colors";

/**
 * Áttekintés (v0.9, CRM-010; v1.7 UX-01/02): a központi feladatlista - alapértelmezetten a bejelentkezett munkatárs nyitott feladatai
 * (assigneeId = user.id), budapesti nap szerint: Lejárt / Ma esedékes / Következő 7 nap / Később / Határidő nélkül, valamint az Összes
 * nyitott. A feladat a közös feladatmodálban kezelhető, ügyféloldalra navigálás nélkül; mentés után a lista a friss adatból
 * újraszámolódik. A csapat összes feladata külön nézetként érhető el.
 */
function Overview({ data }: { data: DataSnapshot }) {
  const { currentUserId } = useCrmData();
  // Az URL a megjelenéskor adja a kiinduló nézetet (Vissza, frissítés, megosztott hivatkozás); utána a helyi állapot az irányadó,
  // és minden változás visszaíródik az URL-be.
  const params = useSearchParams();
  const [scope, setScopeState] = useState<Scope>(() => (params.get("nezet") === TEAM_SLUG ? "team" : "mine"));
  const [picked, setPicked] = useState<DailyFilter | null>(() => SLUG_FILTERS[params.get("szuro") ?? ""] ?? null);
  const lists = dailyTasks(data, new Date(), scope === "mine" ? currentUserId : undefined);
  // Alapértelmezés: ha van lejárt feladat, azzal kezdünk, különben a maiakkal; a kézi választás (az URL-ben) ezt felülírja.
  const active: DailyFilter = picked ?? (lists.overdue.length ? "overdue" : "today");
  const shown = lists[active];
  const activeLabel = DAILY_FILTERS.find((f) => f.key === active)?.label;
  const filterGroup = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const setFilter = (f: DailyFilter) => {
    setPicked(f);
    writeUrl({ scope, filter: f });
  };
  const setScope = (s: Scope) => {
    setScopeState(s);
    writeUrl({ scope: s, filter: picked });
  };
  const select = (f: DailyFilter) => {
    setFilter(f);
    document.getElementById("mai-feladataim")?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  // Egy sorból induló művelet (feladat vagy ügyfél megnyitása) megjegyzi a sort a Vissza utáni visszatéréshez.
  const remember = (e: MouseEvent<HTMLUListElement>) => {
    const li = (e.target as HTMLElement).closest<HTMLLIElement>("li[data-task-id]");
    const id = li?.dataset.taskId;
    if (!id || !(e.target as HTMLElement).closest("a, button")) return;
    setAnchor(id, shown.findIndex((t) => t.id === id));
  };

  // Visszatérés (Vissza gomb): a fókusz a korábbi sorra, ha az már nincs a listán, az ugyanott következőre; üres listánál a szűrőre.
  useEffect(() => {
    const a = takeAnchor();
    if (!a) return;
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLLIElement>("li[data-task-id]") ?? []);
    const row = rows.find((r) => r.dataset.taskId === a.taskId) ?? rows[Math.min(Math.max(a.index, 0), rows.length - 1)];
    const target = row?.querySelector<HTMLElement>("button") ?? filterGroup.current?.querySelector<HTMLElement>("button[aria-pressed=true]");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "center" });
    // Csak az első megjelenéskor: a lista későbbi frissülése nem mozgathatja a fókuszt.
  }, []);

  const mine = scope === "mine";
  return (
    <div className="space-y-6">
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          { label: mine ? "Lejárt feladataim" : "Lejárt (csapat)", value: lists.overdue.length, filter: "overdue" as const },
          { label: mine ? "Mai feladataim" : "Mai (csapat)", value: lists.today.length, filter: "today" as const },
          { label: mine ? "Nyitott feladataim" : "Nyitott (csapat)", value: lists.all.length, filter: "all" as const },
        ].map((s) => (
          <li key={s.filter}>
            <button type="button" onClick={() => select(s.filter)} className="block h-full w-full rounded-lg bg-surface p-4 text-left ring-1 ring-line transition-colors hover:bg-accent-soft">
              <span className="block text-3xl font-semibold tabular-nums">{s.value}</span>
              <span className="mt-1 block text-[13px] text-ink-muted">{s.label}</span>
            </button>
          </li>
        ))}
        <li>
          <Link href="/customers" className="block h-full rounded-lg bg-surface p-4 ring-1 ring-line transition-colors hover:bg-accent-soft">
            <span className="block text-3xl font-semibold tabular-nums">{data.customers.length}</span>
            <span className="mt-1 block text-[13px] text-ink-muted">Ügyfelek</span>
          </Link>
        </li>
      </ul>

      <Card id="mai-feladataim">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold text-ink">{mine ? "Saját feladatok" : "A csapat feladatai"}</h2>
          <div role="group" aria-label="Kinek a feladatai" className="flex flex-wrap gap-2">
            {(["mine", "team"] as const).map((s) => (
              <button key={s} type="button" aria-pressed={scope === s} onClick={() => setScope(s)}
                className={cn(TOGGLE, "min-h-9 px-2.5 text-[13px]", scope === s ? "bg-accent text-on-accent ring-accent" : "bg-surface text-ink ring-line-strong hover:bg-surface-muted")}>
                {s === "mine" ? "Saját feladataim" : "Csapat összes feladata"}
              </button>
            ))}
          </div>
        </div>
        <div ref={filterGroup} role="group" aria-label="Szűrés határidő szerint" className="flex flex-wrap gap-2 border-b border-line p-3">
          {DAILY_FILTERS.map((f) => (
            <button key={f.key} type="button" aria-pressed={active === f.key} onClick={() => setFilter(f.key)}
              className={cn(TOGGLE, f.key === "all" && "sm:ml-auto", active === f.key ? "bg-accent-soft text-accent ring-accent/40" : "bg-surface text-ink ring-line-strong hover:bg-surface-muted")}>
              {f.label}
              <span className={cn("rounded-full px-2 text-xs tabular-nums", f.key === "overdue" && lists.overdue.length ? "bg-danger-soft text-danger" : "bg-surface-muted text-ink-muted")}>{lists[f.key].length}</span>
            </button>
          ))}
        </div>
        <p className="sr-only" role="status" aria-live="polite">{`${activeLabel}: ${shown.length} feladat`}</p>
        {shown.length ? (
          <ul ref={listRef} onClickCapture={remember} className="divide-y divide-line" aria-label={`${activeLabel} feladatok`}>
            {shown.map((t) => <TaskRow key={t.id} task={t} data={data} showCustomer showStatus />)}
          </ul>
        ) : (
          <EmptyState title={EMPTY[active]} hint={mine ? "Csak a hozzád rendelt nyitott feladatok jelennek meg." : undefined} />
        )}
      </Card>
    </div>
  );
}

export default function OverviewPage() {
  return (
    <>
      <PageHeader title="Áttekintés" description="A napi munka: a hozzád rendelt lejárt, mai és közelgő feladatok, és az összes nyitott feladatod. A feladat innen megnyitható és lezárható." />
      <DataGate>
        {(data) =>
          data.customers.length === 0 ? (
            <Card>
              <EmptyState title="Még nincs rögzített ügyfél." hint="Az áttekintés az első ügyfél és feladat rögzítése után jelenik meg." action={<LinkButton href="/customers/new">+ Első ügyfél hozzáadása</LinkButton>} />
            </Card>
          ) : (
            <Suspense fallback={null}><Overview data={data} /></Suspense>
          )
        }
      </DataGate>
    </>
  );
}

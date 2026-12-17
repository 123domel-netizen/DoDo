import { useEffect, useState } from "react";
import { cloudEnabled } from "@/lib/supabase";
import {
  disconnectGoogle,
  executeGoogleSync,
  googleStatus,
  previewGoogleSync,
  startGoogleConnect,
  type GoogleSyncReport,
  type GoogleSyncStatus,
} from "@/lib/googleCalendar/client";

function line(label: string, value: string) {
  return (
    <div className="flex justify-between gap-3 text-[11px]">
      <span className="text-ink-faint">{label}</span>
      <span className="max-w-[60%] truncate text-right text-ink-light">{value}</span>
    </div>
  );
}

function needsReconnect(error: string | null | undefined): boolean {
  if (!error) return false;
  return error === "reconnect_required" || /invalid_grant/i.test(error);
}

function reportText(report: GoogleSyncReport): string {
  if (report.stop === "sync_busy") return "Synchronizacja już trwa.";
  if (report.stop === "reconnect_required") {
    return "Połączenie Google wygasło. Połącz konto ponownie. Wydarzenia nie zostały usunięte.";
  }
  if (report.stop === "error") return "Synchronizacja nie powiodła się. Szczegół jest przy błędzie.";
  if (report.stop === "pause") {
    return `Za dużo nowych pozycji naraz (${report.createdItems} z Google, ${report.createdEvents} do Google). Uruchom ręcznie.`;
  }
  if (report.hardStop || report.stop === "verify_failed") {
    return "Przebieg przerwany, nic nowego nie zostało. Sprawdź błąd i spróbuj ponownie.";
  }
  const tail = report.preview ? "Podgląd, baza bez zmian." : report.stop === "budget"
    ? "Część została. Kliknij jeszcze raz, żeby dokończyć."
    : report.cronEnabled
      ? "Czysty przebieg. Kolejne zmiany mogą iść same."
      : "Zapisane.";
  return `Z Google: ${report.createdItems}, do Google: ${report.createdEvents}, aktualizacje: ${report.updated}, pominięte: ${report.skipped}. ${tail}`;
}

export function GoogleSettings() {
  const [status, setStatus] = useState<GoogleSyncStatus | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    if (!cloudEnabled) return;
    try {
      setStatus(await googleStatus());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Nie udało się odczytać statusu");
    }
  };

  useEffect(() => {
    if (!cloudEnabled) return;
    void googleStatus()
      .then(setStatus)
      .catch((error: unknown) =>
        setMessage(error instanceof Error ? error.message : "Nie udało się odczytać statusu"),
      );
  }, []);

  if (!cloudEnabled) {
    return <p className="text-xs text-ink-faint">Synchronizacja chmurowa nie jest skonfigurowana.</p>;
  }

  const run = async (fn: () => Promise<GoogleSyncReport>) => {
    setBusy(true);
    setMessage(null);
    try {
      const report = await fn();
      setMessage(reportText(report));
      await refresh();
    } catch (error) {
      const raw = error instanceof Error ? error.message : "Synchronizacja nie powiodła się";
      setMessage(
        raw === "reconnect_required"
          ? "Połączenie Google wygasło. Połącz konto ponownie. Wydarzenia nie zostały usunięte."
          : raw,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
        Kalendarz Google
      </div>
      <p className="text-[11px] leading-snug text-ink-faint">
        Wydarzenia z Google są lekko wyszarzone. Wydarzenia utworzone w DoDo wyglądają normalnie.
        Najpierw podgląd, potem wykonanie. Automatyczne odświeżanie wstaje dopiero po przebiegu,
        który nie tworzy żadnej nowej kopii.
      </p>
      <div className="space-y-1 rounded-lg border border-line bg-surface-raised/50 p-2.5">
        {line("połączone", status?.connected ? (status.email || "tak") : "nie")}
        {line("ostatni przebieg", status?.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString("pl-PL") : "—")}
        {line("automatycznie", status?.cronEnabled ? "tak" : "nie")}
        {status?.lastSyncError
          ? line(
              "błąd",
              needsReconnect(status.lastSyncError)
                ? "Połącz konto Google ponownie. Wydarzenia zostały."
                : status.lastSyncError,
            )
          : null}
        {status?.stop && status.stop !== "reconnect_required" && status.stop !== "error"
          ? line("stop", status.stop)
          : null}
      </div>
      {needsReconnect(status?.lastSyncError) && (
        <p className="text-[11px] leading-snug text-ink">
          Połączenie Google wygasło. Wybierz Połącz ponownie i użyj tego samego konta.
          Nie klikaj Rozłącz: wydarzenia zostają w Google, ale DoDo traci ich powiązania.
        </p>
      )}
      {message && <p className="text-[11px] leading-snug text-ink">{message}</p>}
      <div className="flex flex-wrap gap-2">
        {status?.connected ? (
          <>
            {needsReconnect(status.lastSyncError) ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void startGoogleConnect().catch((error: unknown) => {
                    setMessage(error instanceof Error ? error.message : "Nie udało się połączyć");
                    setBusy(false);
                  });
                }}
                className="rounded-md bg-accent px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
              >
                Połącz ponownie
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(previewGoogleSync)}
                  className="rounded-md border border-line px-2 py-1 text-xs text-ink-light transition hover:text-ink disabled:opacity-50"
                >
                  Podgląd
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(executeGoogleSync)}
                  className="rounded-md bg-accent px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
                >
                  Synchronizuj
                </button>
              </>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void disconnectGoogle()
                  .then(() => refresh())
                  .then(() =>
                    setMessage(
                      "Rozłączone. Wydarzenia zostały w Google. Powiązania w DoDo zostały usunięte.",
                    ),
                  )
                  .catch((error: unknown) =>
                    setMessage(error instanceof Error ? error.message : "Nie udało się rozłączyć"),
                  )
                  .finally(() => setBusy(false));
              }}
              title="Zostawia wydarzenia w Google i usuwa ich powiązania w DoDo"
              className="rounded-md border border-line px-2 py-1 text-xs text-ink-light transition hover:text-ink disabled:opacity-50"
            >
              Rozłącz
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void startGoogleConnect().catch((error: unknown) => {
                setMessage(error instanceof Error ? error.message : "Nie udało się połączyć");
                setBusy(false);
              });
            }}
            className="rounded-md bg-accent px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
          >
            Połącz Google Calendar
          </button>
        )}
      </div>
      {status?.connected && (
        <p className="text-[11px] leading-snug text-ink-faint">
          Rozłącz zostawia wydarzenia w Google i usuwa ich powiązania w DoDo.
        </p>
      )}
    </div>
  );
}

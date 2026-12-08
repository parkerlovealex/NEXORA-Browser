import { Badge, Button, CopyButton } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import type { CatalogRead } from "../../../entities/catalog/model/catalogRead";
import { useUaStudio, type UaStudioResult } from "../model/uaStudio";
import { UaBoundary, UaPanel } from "./common";
import { studioResultEntryName } from "./entryList";

/** Card 03 — results (v2.3.0 Stage 3C). This session's generated
 *  user agents, newest first, duplicates kept, each carrying
 *  the release it was generated from and a mark when it was
 *  generated from custom versions. Copying goes through the
 *  model's copy actions — the existing clipboard API and its
 *  failure toast; a failed copy never shows as copied. Results
 *  live in the session store only: they survive navigation and
 *  are gone after a restart. */
export function ResultsCard({ read }: { read: CatalogRead }) {
  const t = useT();
  const results = useUaStudio((s) => s.results);
  const clearResults = useUaStudio((s) => s.clearResults);
  const copyAll = useUaStudio((s) => s.copyAll);
  return (
    <UaPanel
      title={t("userAgent.resultsTitle")}
      actions={
        results.length > 0 ? (
          <>
            <CopyButton
              withText
              size="xsmall"
              label={t("userAgent.copyAll")}
              onCopy={async () => {
                if (!(await copyAll())) throw new Error("copy failed");
              }}
            />
            <Button variant="neutral" mode="ghost" size="xsmall" onClick={clearResults}>
              {t("userAgent.clearResults")}
            </Button>
          </>
        ) : undefined
      }
    >
      {results.length === 0 ? (
        <p className="m-0 text-secondary text-text-soft-400">{t("userAgent.resultsEmpty")}</p>
      ) : (
        <UaBoundary id="results-list">
          <div className="flex flex-col gap-2">
            {results.map((result) => (
              <ResultRow key={result.id} read={read} result={result} />
            ))}
          </div>
        </UaBoundary>
      )}
    </UaPanel>
  );
}

function ResultRow({ read, result }: { read: CatalogRead; result: UaStudioResult }) {
  const t = useT();
  const copyResult = useUaStudio((s) => s.copyResult);
  return (
    <div className="flex flex-col gap-1 rounded-control bg-bg-weak-50 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-secondary font-medium text-text-sub-600">
            {studioResultEntryName(read, result.templateId)}
          </span>
          {result.customVersions && (
            <Badge color="information" size="small">
              {t("userAgent.resultCustom")}
            </Badge>
          )}
        </span>
        <CopyButton
          onCopy={async () => {
            if (!(await copyResult(result.id))) throw new Error("copy failed");
          }}
        />
      </div>
      <p data-selectable className="mono m-0 break-all text-secondary text-text-sub-600">
        {result.ua}
      </p>
      <span className="text-secondary text-text-soft-400">
        {t("userAgent.resultRelease", { release: result.releaseId })}
      </span>
    </div>
  );
}

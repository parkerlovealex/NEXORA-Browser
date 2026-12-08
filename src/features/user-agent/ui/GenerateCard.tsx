import { useEffect, useMemo } from "react";
import { Badge, Button } from "@proxyshard/shardx-ui-kit";
import { useT, type T } from "../../../shared/i18n";
import type { CatalogRead } from "../../../entities/catalog/model/catalogRead";
import {
  studioAndroidDevices,
  studioDeviceBrowserVersions,
  studioDeviceFacts,
  studioTemplateInputs,
  useUaStudio,
} from "../model/uaStudio";
import { Field } from "../../../shared/ui/Field";
import { SelectField } from "../../../shared/ui/SelectField";
import { UaPanel } from "./common";
import {
  studioDeviceLabel,
  studioEntryRows,
  studioPlatformOptions,
  studioVersionsAreCustom,
  type StudioEntryRow,
} from "./entryList";

/** Card 02 — generate (v2.3.0 Stage 3C). Platform selection,
 *  the platform's entry rows with their eligibility labels,
 *  the version fields of the selected verified entry, and —
 *  for an Android entry — generation with a recorded device.
 *  All state lives in the accepted Stage 3B store; this card
 *  only presents it. Candidates and deferred entries render as
 *  disabled rows with their catalog explanation and no action:
 *  they can never be selected, here or in the model. */
export function GenerateCard({ read }: { read: CatalogRead }) {
  const t = useT();
  const platform = useUaStudio((s) => s.platform);
  const templateId = useUaStudio((s) => s.templateId);
  const browserVersion = useUaStudio((s) => s.browserVersion);
  const engineVersion = useUaStudio((s) => s.engineVersion);
  const osVersionToken = useUaStudio((s) => s.osVersionToken);
  const deviceId = useUaStudio((s) => s.deviceId);
  const deviceBrowserVersion = useUaStudio((s) => s.deviceBrowserVersion);
  const lastError = useUaStudio((s) => s.lastError);
  const selectPlatform = useUaStudio((s) => s.selectPlatform);
  const selectTemplate = useUaStudio((s) => s.selectTemplate);
  const setBrowserVersion = useUaStudio((s) => s.setBrowserVersion);
  const setEngineVersion = useUaStudio((s) => s.setEngineVersion);
  const setOsVersionToken = useUaStudio((s) => s.setOsVersionToken);
  const selectDevice = useUaStudio((s) => s.selectDevice);
  const setDeviceBrowserVersion = useUaStudio((s) => s.setDeviceBrowserVersion);
  const generate = useUaStudio((s) => s.generate);
  const generateDevice = useUaStudio((s) => s.generateDevice);

  const platforms = useMemo(() => studioPlatformOptions(read), [read]);
  const rows = useMemo(
    () => (platform !== null ? studioEntryRows(read, platform) : []),
    [read, platform],
  );
  const template = useMemo(
    () => (templateId !== null ? read.unifiedTemplate(templateId) : null),
    [read, templateId],
  );
  const inputs = useMemo(
    () => (templateId !== null ? studioTemplateInputs(read, templateId) : null),
    [read, templateId],
  );
  const custom =
    inputs !== null &&
    studioVersionsAreCustom(inputs, { browserVersion, engineVersion, osVersionToken });

  const isAndroid = template?.os_id === "android";
  const devices = useMemo(
    () => (isAndroid ? studioAndroidDevices(read) : []),
    [read, isAndroid],
  );
  const deviceVersions = useMemo(
    () =>
      isAndroid && typeof template?.browser_id === "string"
        ? studioDeviceBrowserVersions(read, template.browser_id)
        : [],
    [read, isAndroid, template],
  );
  const facts = useMemo(
    () => (isAndroid && deviceId !== null ? studioDeviceFacts(read, deviceId) : null),
    [read, isAndroid, deviceId],
  );

  // The device controls always hold a recorded choice: the
  // first device until one is picked, and the newest recorded
  // browser version (the version lists run newest first)
  // whenever the current value is not in the list.
  useEffect(() => {
    if (isAndroid && devices.length > 0 && !devices.some((d: any) => d.id === deviceId)) {
      selectDevice(devices[0].id);
    }
  }, [isAndroid, devices, deviceId, read, selectDevice]);
  useEffect(() => {
    if (
      isAndroid &&
      deviceVersions.length > 0 &&
      !deviceVersions.includes(deviceBrowserVersion)
    ) {
      setDeviceBrowserVersion(deviceVersions[0]);
    }
  }, [isAndroid, deviceVersions, deviceBrowserVersion, setDeviceBrowserVersion]);

  return (
    <UaPanel title={t("userAgent.generateTitle")}>
      <SelectField
        label={t("userAgent.platformLabel")}
        value={platform ?? ""}
        options={platforms.map((p) => ({ value: p.id, label: p.displayName }))}
        onChange={(value) => selectPlatform(value)}
      />
      <div className="flex flex-col gap-1">
        <span className="text-section-label text-text-soft-400">{t("userAgent.browserLabel")}</span>
        {rows.map((row) => (
          <EntryRow
            key={row.templateId}
            t={t}
            row={row}
            selected={row.templateId === templateId}
            onSelect={() => selectTemplate(row.templateId, read)}
          />
        ))}
      </div>
      {templateId !== null && inputs !== null && (
        <div className="flex flex-col gap-2">
          <Field
            label={t("userAgent.browserVersionLabel")}
            value={browserVersion}
            onChange={(value) => setBrowserVersion(value)}
            mono
          />
          {inputs.needsEngineVersion && (
            <Field
              label={t("userAgent.engineVersionLabel")}
              value={engineVersion}
              onChange={(value) => setEngineVersion(value)}
              mono
            />
          )}
          <Field
            label={t("userAgent.osTokenLabel")}
            value={osVersionToken}
            onChange={(value) => setOsVersionToken(value)}
            mono
          />
          <p className="m-0 text-secondary text-text-soft-400">
            {custom ? t("userAgent.customNote") : t("userAgent.recordedPairNote")}
          </p>
          <div>
            <Button
              variant="primary"
              mode="filled"
              size="small"
              onClick={() => generate(read)}
            >
              {t("userAgent.generate")}
            </Button>
          </div>
        </div>
      )}
      {isAndroid && devices.length > 0 && (
        <div className="flex flex-col gap-2 border-t border-stroke-soft-200 pt-3">
          <h3 className="m-0 text-secondary font-medium text-text-soft-400">
            {t("userAgent.deviceTitle")}
          </h3>
          <SelectField
            label={t("uaCatalog.device")}
            value={deviceId ?? ""}
            options={devices.map((d: any) => ({ value: d.id as string, label: studioDeviceLabel(d) }))}
            onChange={(value) => selectDevice(value)}
            isSearchable={devices.length > 12}
          />
          <SelectField
            label={t("userAgent.browserVersionLabel")}
            value={deviceBrowserVersion}
            options={deviceVersions.map((v) => ({ value: v, label: v }))}
            onChange={(value) => setDeviceBrowserVersion(value)}
          />
          {facts !== null && (
            <p className="m-0 text-secondary text-text-soft-400">
              {facts.build !== null
                ? t("userAgent.deviceFacts", { os: facts.osVersion ?? "", build: facts.build })
                : t("userAgent.deviceFactsNoBuild", { os: facts.osVersion ?? "" })}
            </p>
          )}
          <div>
            <Button
              variant="neutral"
              mode="stroke"
              size="small"
              onClick={() => generateDevice(read)}
            >
              {t("userAgent.generateDevice")}
            </Button>
          </div>
        </div>
      )}
      {lastError !== null && (
        <p className="m-0 text-secondary text-text-soft-400">{lastError}</p>
      )}
    </UaPanel>
  );
}

function EntryRow({
  t,
  row,
  selected,
  onSelect,
}: {
  t: T;
  row: StudioEntryRow;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-control bg-bg-weak-50 px-3 py-2">
      <div className="flex min-w-0 flex-col">
        <span className="text-secondary text-text-sub-600">{row.browserName}</span>
        {row.classification === "verified" && row.fixtureBrowserVersion !== null && (
          <span className="text-secondary text-text-soft-400">{row.fixtureBrowserVersion}</span>
        )}
        {row.classification === "candidate" && (
          <span className="text-secondary text-text-soft-400">{t("userAgent.candidateNote")}</span>
        )}
        {row.classification === "deferred" && (
          <span className="text-secondary text-text-soft-400">{t("userAgent.deferredNote")}</span>
        )}
      </div>
      <span className="flex shrink-0 items-center gap-2">
        {row.classification === "verified" && (
          <>
            <Badge color="success" size="small">
              {t("uaCatalog.verified")}
            </Badge>
            {selected ? (
              <Button size="xsmall" variant="primary" mode="filled" disabled>
                {t("uaCatalog.current")}
              </Button>
            ) : (
              <Button size="xsmall" variant="neutral" mode="stroke" onClick={onSelect}>
                {t("userAgent.select")}
              </Button>
            )}
          </>
        )}
        {row.classification === "candidate" && (
          <Badge color="warning" size="small">
            {t("userAgent.unverifiedCandidate")}
          </Badge>
        )}
        {row.classification === "deferred" && (
          <Badge color="gray" size="small">
            {t("userAgent.deferred")}
          </Badge>
        )}
      </span>
    </div>
  );
}

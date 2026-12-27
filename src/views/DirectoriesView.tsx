import React, { useState } from 'react';
import { Broadcast, Check, CheckCircle, Copy, PaperPlaneTilt, PlugsConnected, Plus, Trash } from '@phosphor-icons/react';
import { api } from '../api';
import { errorText } from '../format';
import { useArmedConfirmKey } from '../motion';
import type { AppSettings, DirectoryKind, DirectorySource } from '../types';

interface DirectoriesViewProps {
  directories: DirectorySource[];
  settings: AppSettings;
  offline?: boolean;
  onRefreshDirectories: () => Promise<void>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onNotify: (msg: string) => void;
}

// Shortcuts that fill in the form below. Two public presets that used to be
// here are gone: the Feedbooks catalog address now answers 404, and the
// ManyBooks feed lists titles without download links, so it found nothing.
const OPDS_PRESETS: Array<{ name: string; kind: DirectoryKind; url: string; description: string }> = [
  {
    name: 'Calibre-Web Local OPDS',
    kind: 'opds',
    url: 'http://calibre-web-automated:8083/opds',
    description: 'Connect to your own Calibre-Web-Automated OPDS feed inside Docker.'
  },
  {
    name: 'Shelfmark (Docker Profile)',
    kind: 'shelfmark',
    url: 'http://shelfmark:8084',
    description: 'Enable via: docker compose --profile shelfmark up -d'
  },
  {
    name: 'Readarr (Docker Profile)',
    kind: 'readarr',
    url: 'http://readarr:8787',
    description: 'Enable via: docker compose --profile arr up -d'
  }
];

export const DirectoriesView: React.FC<DirectoriesViewProps> = ({
  directories,
  settings,
  offline = false,
  onRefreshDirectories,
  onSaveSettings,
  onNotify
}) => {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<DirectoryKind>('opds');
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const {
    arm: armDeleteDir,
    disarm: disarmDeleteDir,
    isArmed: isDeleteDirArmed,
    containerRef: deleteBtnRef
  } = useArmedConfirmKey<string, HTMLButtonElement>(4500);

  // Only what has been typed is kept here. Everything else shows the saved
  // settings, also when those arrive after this view has opened.
  const [settingsDraft, setSettingsDraft] = useState<Partial<AppSettings>>({});
  const formSettings: AppSettings = { ...settings, ...settingsDraft };
  const editSettings = (patch: Partial<AppSettings>) => setSettingsDraft((draft) => ({ ...draft, ...patch }));
  const [savingSettings, setSavingSettings] = useState(false);
  const [addingDirectory, setAddingDirectory] = useState(false);
  const [testingKindle, setTestingKindle] = useState(false);
  const [kindleTest, setKindleTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [copiedOpds, setCopiedOpds] = useState(false);
  const [smtpFromToggled, setSmtpFromToggled] = useState<boolean | null>(null);
  const hasCustomFrom = Boolean(formSettings.smtpFrom && formSettings.smtpFrom !== formSettings.smtpUser);
  const smtpFromOpen = smtpFromToggled ?? hasCustomFrom;

  const opdsUrl = `${window.location.origin}/opds`;
  const handleCopyOpds = async () => {
    try {
      await navigator.clipboard.writeText(opdsUrl);
      setCopiedOpds(true);
      onNotify('Copied OPDS catalog URL');
      window.setTimeout(() => setCopiedOpds(false), 2200);
    } catch {
      onNotify(`OPDS URL: ${opdsUrl}`);
    }
  };

  const handleAddDirectory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !url.trim() || addingDirectory || offline) return;
    const usesKey = kind === 'readarr' || kind === 'shelfmark';
    setAddingDirectory(true);
    try {
      await api.createDirectory({
        name: name.trim(),
        kind,
        url: url.trim(),
        // Only the fields this kind of directory shows are sent.
        api_key: usesKey ? apiKey.trim() : '',
        username: kind === 'opds' ? username.trim() : '',
        password: kind === 'opds' ? password : '',
        description: `Custom ${kind.toUpperCase()} searchable directory.`
      });
      setName('');
      setUrl('');
      setApiKey('');
      setUsername('');
      setPassword('');
      onNotify(`Added directory “${name.trim()}” to Dig Next`);
      await onRefreshDirectories();
    } catch (err) {
      onNotify(errorText(err, 'Failed to add directory'));
    } finally {
      setAddingDirectory(false);
    }
  };

  const applyPreset = (p: (typeof OPDS_PRESETS)[number]) => {
    setName(p.name);
    setKind(p.kind);
    setUrl(p.url);
  };

  const handleToggle = async (dir: DirectorySource) => {
    if (offline) return;
    try {
      await api.updateDirectory(dir.id, { enabled: dir.enabled ? 0 : 1 });
      await onRefreshDirectories();
    } catch (err) {
      onNotify(errorText(err, `Could not change ${dir.name}`));
    }
  };

  const handleTest = async (dir: DirectorySource) => {
    if (testingIds.has(dir.id) || offline) return;
    setTestingIds((prev) => {
      const next = new Set(prev);
      next.add(dir.id);
      return next;
    });
    try {
      const res = await api.testDirectory(dir.id);
      setTestResults((prev) => ({
        ...prev,
        [dir.id]: { ok: res.ok, message: `${res.message} (${res.latencyMs}ms)` }
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [dir.id]: { ok: false, message: err instanceof Error ? err.message : 'Connection failed' }
      }));
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev);
        next.delete(dir.id);
        return next;
      });
    }
  };

  const handleDelete = async (dir: DirectorySource) => {
    if (offline) return;
    if (!isDeleteDirArmed(dir.id)) {
      armDeleteDir(dir.id);
      return;
    }
    disarmDeleteDir();
    try {
      await api.deleteDirectory(dir.id);
      onNotify(`Removed ${dir.name}`);
      await onRefreshDirectories();
    } catch (err) {
      onNotify(errorText(err, `Could not remove ${dir.name}`));
    }
  };

  const changedSettings = (Object.keys(settingsDraft) as Array<keyof AppSettings>).reduce<Partial<AppSettings>>(
    (acc, key) => {
      if (settingsDraft[key] !== settings[key]) {
        acc[key] = settingsDraft[key] as never;
      }
      return acc;
    },
    {}
  );
  const hasUnsaved = Object.keys(changedSettings).length > 0;

  const handleSaveDelivery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingSettings || offline) return;
    setSavingSettings(true);
    try {
      await onSaveSettings(changedSettings);
      setSettingsDraft({});
      onNotify('Saved Kindle & home server delivery settings');
    } catch (err) {
      onNotify(errorText(err, 'Could not save the delivery settings'));
    } finally {
      setSavingSettings(false);
    }
  };

  /** The test uses what is saved, so anything typed is saved first. */
  const handleTestKindle = async () => {
    if (testingKindle || savingSettings || offline) return;
    setTestingKindle(true);
    setKindleTest(null);
    try {
      if (hasUnsaved) {
        await onSaveSettings(changedSettings);
        setSettingsDraft({});
      }
      const { message } = await api.testKindle();
      setKindleTest({ ok: true, message });
    } catch (err) {
      setKindleTest({ ok: false, message: errorText(err, 'The test could not be sent') });
    } finally {
      setTestingKindle(false);
    }
  };

  return (
    <section className="flex flex-col gap-9">
      {/* Section 1: Searchable Directories */}
      <div>
        <div className="pb-4 border-b border-[#f4f1ea]/10 mb-5">
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            MULTI-SOURCE SEARCH ENGINE
          </div>
          <h1 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            Search{' '}
            <em className="font-serif-editorial italic font-normal text-[#e2729b]">directories.</em>
          </h1>
          <p className="text-[13px] text-[#968f84] mt-2 max-w-[600px]">
            Add any OPDS catalog, local mounted folder, Shelfmark instance, or Readarr server. Enabled sources appear immediately in Dig Next—no Docker restart required.
          </p>
        </div>

        <div className="flex flex-col divide-y divide-[#f4f1ea]/10 border-y border-[#f4f1ea]/10 mb-6">
          {directories.map((dir) => {
            const tr = testResults[dir.id];
            const armed = isDeleteDirArmed(dir.id);
            return (
              <div
                key={dir.id}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-[14px] text-[#f4f1ea]">{dir.name}</span>
                    <span className="font-mono-editorial text-[10px] uppercase tracking-[0.08em] px-2 py-0.5 rounded-full bg-[#1e1d1b] text-[#e2729b]">
                      {dir.kind.replace('_', ' ')}
                    </span>
                  </div>
                  {dir.description && (
                    <div className="text-[12px] text-[#968f84] leading-snug mt-0.5">
                      {dir.description}
                    </div>
                  )}
                  <div className="font-mono-editorial text-[11px] text-[#8c8579] truncate mt-0.5">
                    {dir.url || 'Built-in endpoint'}
                  </div>
                  {tr && (
                    <div
                      className={`font-mono-editorial text-[11px] mt-1 ${
                        tr.ok ? 'text-[#86efac]' : 'text-[#f87171]'
                      }`}
                    >
                      {tr.ok ? '✓ ' : '✕ '}
                      {tr.message}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  <button
                    type="button"
                    onClick={() => handleTest(dir)}
                    disabled={testingIds.has(dir.id) || offline}
                    title={offline ? 'Connect to the server to test directories' : undefined}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[44px] sm:min-h-[34px] bg-[#1e1d1b] hover:bg-[#262421] disabled:opacity-45 disabled:cursor-default border border-[#f4f1ea]/12 rounded-md px-3 sm:px-2.5 py-1.5 font-mono-editorial text-[11px] text-[#c9c4ba] cursor-pointer"
                  >
                    <PlugsConnected size={13} />
                    {testingIds.has(dir.id) ? 'Testing…' : 'Test'}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleToggle(dir)}
                    disabled={offline}
                    title={offline ? 'Connect to the server to change directories' : undefined}
                    aria-pressed={Boolean(dir.enabled)}
                    className={`min-h-[44px] sm:min-h-[34px] font-mono-editorial text-[11px] px-3 sm:px-2.5 py-1.5 rounded-md border cursor-pointer disabled:opacity-45 disabled:cursor-default ${
                      dir.enabled
                        ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-transparent border-[#f4f1ea]/15 text-[#8c8579]'
                    }`}
                  >
                    {dir.enabled ? 'Enabled' : 'Paused'}
                  </button>

                  {!dir.built_in && (
                    <button
                      ref={armed ? deleteBtnRef : undefined}
                      type="button"
                      onClick={() => handleDelete(dir)}
                      disabled={offline}
                      title={offline ? 'Connect to the server to remove directories' : armed ? 'Tap again to remove this directory' : 'Remove directory'}
                      aria-label={armed ? `Confirm removing ${dir.name}` : `Remove ${dir.name}`}
                      className={`inline-flex items-center justify-center gap-1.5 min-w-[44px] min-h-[44px] sm:min-w-[34px] sm:min-h-[34px] px-2.5 sm:px-2 rounded-md bg-transparent border font-mono-editorial text-[11px] cursor-pointer disabled:opacity-45 disabled:cursor-default transition-colors ${
                        armed
                          ? 'border-[#f87171] text-[#f87171]'
                          : 'border-[#f4f1ea]/10 hover:border-[#f87171] text-[#968f84] hover:text-[#f87171]'
                      }`}
                    >
                      <Trash size={14} />
                      {armed && <span>Remove?</span>}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Add Custom Directory Form */}
        <div className="bg-[#12110f] border border-[#f4f1ea]/10 rounded-xl p-4 sm:p-5">
          <div className="mb-3">
            <span className="block font-mono-editorial text-[11px] tracking-[0.12em] uppercase text-[#e2729b] mb-2.5">
              + Add Another Directory
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {OPDS_PRESETS.map((p) => (
                <button
                  key={p.name}
                  type="button"
                  disabled={offline}
                  onClick={() => applyPreset(p)}
                  className="text-left bg-[#1e1d1b] hover:bg-[#262421] disabled:opacity-45 disabled:cursor-default border border-[#f4f1ea]/10 hover:border-[#e2729b]/50 rounded-lg px-3 py-2 cursor-pointer transition-colors"
                >
                  <div className="font-mono-editorial text-[10.5px] text-[#f4f1ea]">{p.name}</div>
                  <div className="text-[11px] text-[#968f84] mt-0.5 leading-snug">{p.description}</div>
                </button>
              ))}
            </div>
          </div>

          <form onSubmit={handleAddDirectory} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Directory name (e.g. Calibre-Web, My OPDS)"
              aria-label="Directory name"
              maxLength={80}
              required
              className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />

            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as DirectoryKind)}
              aria-label="Directory kind"
              className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg pl-3 pr-8 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            >
              <option value="opds">Custom OPDS / Atom Feed URL</option>
              <option value="local_folder">Local Server Folder Path</option>
              <option value="shelfmark">Shelfmark Instance</option>
              <option value="readarr">Readarr API</option>
            </select>

            <input
              type="text"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={
                kind === 'local_folder'
                  ? '/data/watch or C:\\Books'
                  : kind === 'opds'
                    ? 'https://example.org/opds?q={searchTerms}'
                    : kind === 'readarr'
                      ? 'http://readarr:8787'
                      : 'http://shelfmark:8084'
              }
              aria-label={kind === 'local_folder' ? 'Folder path on the server' : 'Directory URL'}
              required
              className="sm:col-span-2 bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[11.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />

            {(kind === 'readarr' || kind === 'shelfmark') && (
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="API Key (optional for Shelfmark, required for Readarr)"
                aria-label="API key"
                autoComplete="new-password"
                className="sm:col-span-2 bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[11.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
              />
            )}

            {kind === 'opds' && (
              <>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="OPDS Username (optional)"
                  aria-label="OPDS username"
                  autoComplete="off"
                  className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="OPDS Password (optional)"
                  aria-label="OPDS password"
                  autoComplete="new-password"
                  className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                />
              </>
            )}

            <div className="sm:col-span-2 flex justify-end">
              <button
                type="submit"
                disabled={addingDirectory || offline}
                title={offline ? 'Connect to the server to add directories' : undefined}
                className="inline-flex items-center gap-1.5 bg-[#a8385f] hover:bg-[#b63b66] disabled:opacity-45 disabled:cursor-default text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer transition-colors"
              >
                <Plus size={14} /> {offline ? 'Unavailable offline' : 'Add Directory'}
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Section 2: Kindle & Home Server Delivery */}
      <div>
        <div className="pb-4 border-b border-[#f4f1ea]/10 mb-5">
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            DELIVERY PIPELINE
          </div>
          <h3 className="font-serif-editorial italic font-normal text-[24px] text-[#f4f1ea] m-0">
            Kindle &amp; Calibre-Web-Automated
          </h3>
        </div>

        <form onSubmit={handleSaveDelivery} className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label htmlFor="settings-kindleEmail" className="block font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] mb-1">
              Kindle Email (@kindle.com)
            </label>
            <input
              id="settings-kindleEmail"
              type="email"
              value={formSettings.kindleEmail}
              onChange={(e) => editSettings({ kindleEmail: e.target.value })}
              placeholder="yourname_xyz@kindle.com"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label htmlFor="settings-cwaIngestDir" className="block font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] mb-1">
              Calibre-Web-Automated Ingest Folder
            </label>
            <input
              id="settings-cwaIngestDir"
              type="text"
              value={formSettings.cwaIngestDir}
              onChange={(e) => editSettings({ cwaIngestDir: e.target.value })}
              placeholder="/data/cwa-ingest"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[11.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label htmlFor="settings-smtpHost" className="block font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] mb-1">
              SMTP Host (Direct Send-to-Kindle)
            </label>
            <input
              id="settings-smtpHost"
              type="text"
              value={formSettings.smtpHost}
              onChange={(e) => editSettings({ smtpHost: e.target.value })}
              placeholder="smtp.gmail.com"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label htmlFor="settings-smtpPort" className="block font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] mb-1">
              SMTP Port
            </label>
            <input
              id="settings-smtpPort"
              type="text"
              value={formSettings.smtpPort}
              inputMode="numeric"
              onChange={(e) => editSettings({ smtpPort: e.target.value })}
              placeholder="587"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label htmlFor="settings-smtpUser" className="block font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] mb-1">
              SMTP Username / Approved Sender Email
            </label>
            <input
              id="settings-smtpUser"
              type="text"
              value={formSettings.smtpUser}
              onChange={(e) => {
                const next = e.target.value;
                // This one field is both the SMTP login and the sender address. A sender
                // that was set separately (SMTP_FROM) is left as it is.
                const linked = formSettings.smtpFrom === '' || formSettings.smtpFrom === formSettings.smtpUser;
                editSettings(linked ? { smtpUser: next, smtpFrom: next } : { smtpUser: next });
              }}
              placeholder="you@gmail.com"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label htmlFor="settings-smtpPass" className="block font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] mb-1">
              SMTP App Password
            </label>
            <input
              id="settings-smtpPass"
              type="password"
              value={formSettings.smtpPass}
              autoComplete="new-password"
              onChange={(e) => editSettings({ smtpPass: e.target.value })}
              placeholder="App password"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div className="sm:col-span-2">
            <button
              type="button"
              onClick={() => setSmtpFromToggled(!smtpFromOpen)}
              aria-expanded={smtpFromOpen}
              className="bg-transparent border-0 p-0 py-1 font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer transition-colors"
            >
              {smtpFromOpen ? '▾ Hide separate sender address (From)' : '▸ Use a separate approved sender address (From)'}
            </button>
            {smtpFromOpen && (
              <div className="mt-2 sm:max-w-[calc(50%-0.4375rem)]">
                <label htmlFor="settings-smtpFrom" className="block font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] mb-1">
                  SMTP From Address (Optional)
                </label>
                <input
                  id="settings-smtpFrom"
                  type="email"
                  value={formSettings.smtpFrom}
                  onChange={(e) => editSettings({ smtpFrom: e.target.value })}
                  placeholder={formSettings.smtpUser || 'approved-sender@example.com'}
                  className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                />
                <p className="m-0 mt-1 text-[11.5px] text-[#8c8579]">
                  Only needed if your SMTP username differs from the sender approved in your Amazon Kindle settings.
                </p>
              </div>
            )}
          </div>

          <div className="sm:col-span-2 flex items-center justify-between pt-2 flex-wrap gap-3">
            <label className="inline-flex items-center gap-2 text-[12.5px] text-[#c9c4ba] cursor-pointer">
              <input
                type="checkbox"
                checked={formSettings.autoSendKindle === 'true'}
                onChange={(e) => editSettings({ autoSendKindle: e.target.checked ? 'true' : 'false' })}
                className="accent-[#e2729b]"
              />
              Auto-email fetched EPUBs directly to Kindle
            </label>

            <div className="flex items-center gap-2 flex-wrap ml-auto">
              <button
                type="button"
                onClick={handleTestKindle}
                disabled={testingKindle || savingSettings || offline}
                title={offline ? 'Connect to the server to send a test email' : undefined}
                className="inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg cursor-pointer disabled:opacity-45 disabled:cursor-default"
              >
                <PaperPlaneTilt size={15} />
                {testingKindle ? 'Sending…' : hasUnsaved ? 'Save & send a test' : 'Send a test to my Kindle'}
              </button>
              <button
                type="submit"
                disabled={savingSettings || testingKindle || offline}
                title={offline ? 'Connect to the server to save settings' : undefined}
                className="inline-flex items-center gap-1.5 bg-[#a8385f] hover:bg-[#b63b66] disabled:opacity-45 disabled:cursor-default text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer transition-colors"
              >
                <CheckCircle size={15} />
                {savingSettings ? 'Saving…' : offline ? 'Offline' : 'Save Delivery Settings'}
              </button>
            </div>
          </div>

          {kindleTest && (
            <p
              role={kindleTest.ok ? undefined : 'alert'}
              className={`sm:col-span-2 m-0 text-[13px] leading-relaxed break-words ${
                kindleTest.ok ? 'text-[#86efac]' : 'text-[#f87171]'
              }`}
            >
              {kindleTest.ok ? '✓ ' : '✕ '}
              {kindleTest.message}
            </p>
          )}
        </form>
      </div>

      {/* Section 3: Built-in Folio OPDS Server */}
      <div>
        <div className="pb-4 border-b border-[#f4f1ea]/10 mb-5">
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            SHARE YOUR LIBRARY
          </div>
          <h3 className="font-serif-editorial italic font-normal text-[24px] text-[#f4f1ea] m-0">
            Folio OPDS Server
          </h3>
          <p className="text-[13px] text-[#968f84] mt-1.5 max-w-[600px] mb-0">
            Browse and download your stored EPUBs &amp; PDFs directly from KOReader, Kobo, Boox, PocketBook, or Moon+ Reader.
          </p>
        </div>

        <div className="bg-[#12110f] border border-[#f4f1ea]/10 rounded-xl p-4 sm:p-5 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 font-mono-editorial text-[10.5px] tracking-[0.1em] uppercase text-[#86efac]">
              <Broadcast size={14} />
              OPDS 1.2 Catalog Live
            </div>
            <span className="font-mono-editorial text-[10.5px] text-[#8c8579]">
              Uses your Folio login (HTTP Basic Auth) when FOLIO_PASSWORD is set
            </span>
          </div>

          <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            <code className="flex-1 min-w-0 bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[12px] text-[#f4f1ea] truncate">
              {opdsUrl}
            </code>
            <button
              type="button"
              onClick={handleCopyOpds}
              className="inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 rounded-lg px-3.5 py-2 font-mono-editorial text-[11.5px] text-[#f4f1ea] cursor-pointer shrink-0 transition-colors"
            >
              {copiedOpds ? <Check size={13} className="text-[#86efac]" /> : <Copy size={13} />}
              {copiedOpds ? 'Copied' : 'Copy URL'}
            </button>
          </div>

          <div className="font-mono-editorial text-[10.5px] text-[#8c8579] flex flex-wrap gap-x-4 gap-y-1">
            <span>All books: /opds/all</span>
            <span>Recent: /opds/recent</span>
            <span>By shelf: /opds/shelves</span>
            <span>Search: /opds/search?q=…</span>
          </div>
        </div>
      </div>
    </section>
  );
};

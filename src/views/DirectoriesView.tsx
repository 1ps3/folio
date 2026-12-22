import React, { useState } from 'react';
import { CheckCircle, PlugsConnected, Plus, Trash } from '@phosphor-icons/react';
import { api } from '../api';
import type { AppSettings, DirectoryKind, DirectorySource } from '../types';

interface DirectoriesViewProps {
  directories: DirectorySource[];
  settings: AppSettings;
  onRefreshDirectories: () => Promise<void>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onNotify: (msg: string) => void;
}

const OPDS_PRESETS: Array<{ name: string; kind: DirectoryKind; url: string; description: string }> = [
  {
    name: 'Feedbooks Public Domain',
    kind: 'opds',
    url: 'https://catalog.feedbooks.com/publicdomain/browse/top.atom',
    description: 'Curated public-domain OPDS catalog with direct EPUB downloads.'
  },
  {
    name: 'ManyBooks OPDS',
    kind: 'opds',
    url: 'https://manybooks.net/opds/index.php',
    description: 'Open public-domain & indie OPDS catalog.'
  },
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
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});

  const [formSettings, setFormSettings] = useState<AppSettings>(settings);
  const [savingSettings, setSavingSettings] = useState(false);

  const handleAddDirectory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !url.trim()) return;
    try {
      await api.createDirectory({
        name: name.trim(),
        kind,
        url: url.trim(),
        api_key: apiKey.trim(),
        username: username.trim(),
        password: password.trim(),
        description: `Custom ${kind.toUpperCase()} searchable directory.`
      });
      setName('');
      setUrl('');
      setApiKey('');
      setUsername('');
      setPassword('');
      await onRefreshDirectories();
      onNotify(`Added directory “${name.trim()}” to Dig Next`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to add directory');
    }
  };

  const applyPreset = (p: (typeof OPDS_PRESETS)[number]) => {
    setName(p.name);
    setKind(p.kind);
    setUrl(p.url);
  };

  const handleToggle = async (dir: DirectorySource) => {
    await api.updateDirectory(dir.id, { enabled: dir.enabled ? 0 : 1 });
    await onRefreshDirectories();
  };

  const handleTest = async (dir: DirectorySource) => {
    setTestingId(dir.id);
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
      setTestingId(null);
    }
  };

  const handleDelete = async (dir: DirectorySource) => {
    await api.deleteDirectory(dir.id);
    await onRefreshDirectories();
    onNotify(`Removed ${dir.name}`);
  };

  const handleSaveDelivery = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      await onSaveSettings(formSettings);
      onNotify('Saved Kindle & home server delivery settings');
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <section className="flex flex-col gap-9">
      {/* Section 1: Searchable Directories */}
      <div>
        <div className="pb-4 border-b border-[#f4f1ea]/10 mb-5">
          <div className="font-mono-editorial text-[9px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            MULTI-SOURCE SEARCH ENGINE
          </div>
          <h2 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            Search{' '}
            <em className="font-serif-editorial italic font-normal text-[#e2729b]">directories.</em>
          </h2>
          <p className="text-[13px] text-[#8f887d] mt-2 max-w-[600px]">
            Add any OPDS catalog, local mounted folder, Shelfmark instance, or Readarr server. Enabled sources appear immediately in Dig Next—no Docker restart required.
          </p>
        </div>

        <div className="flex flex-col divide-y divide-[#f4f1ea]/10 border-y border-[#f4f1ea]/10 mb-6">
          {directories.map((dir) => {
            const tr = testResults[dir.id];
            return (
              <div
                key={dir.id}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-[14px] text-[#f4f1ea]">{dir.name}</span>
                    <span className="font-mono-editorial text-[9px] uppercase tracking-[0.08em] px-2 py-0.5 rounded-full bg-[#1e1d1b] text-[#e2729b]">
                      {dir.kind.replace('_', ' ')}
                    </span>
                  </div>
                  <div className="font-mono-editorial text-[10px] text-[#6f6a62] truncate mt-0.5">
                    {dir.url || 'Built-in endpoint'}
                  </div>
                  {tr && (
                    <div
                      className={`font-mono-editorial text-[10px] mt-1 ${
                        tr.ok ? 'text-[#86efac]' : 'text-[#f87171]'
                      }`}
                    >
                      {tr.ok ? '✓ ' : '✕ '}
                      {tr.message}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleTest(dir)}
                    disabled={testingId === dir.id}
                    className="inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 rounded-md px-2.5 py-1.5 font-mono-editorial text-[10px] text-[#c9c4ba] cursor-pointer"
                  >
                    <PlugsConnected size={12} />
                    {testingId === dir.id ? 'Testing…' : 'Test'}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleToggle(dir)}
                    className={`font-mono-editorial text-[10px] px-2.5 py-1.5 rounded-md border cursor-pointer ${
                      dir.enabled
                        ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-transparent border-[#f4f1ea]/15 text-[#6f6a62]'
                    }`}
                  >
                    {dir.enabled ? 'Enabled' : 'Paused'}
                  </button>

                  {!dir.built_in && (
                    <button
                      type="button"
                      onClick={() => handleDelete(dir)}
                      title="Remove directory"
                      className="p-1.5 rounded-md bg-transparent border border-[#f4f1ea]/10 hover:border-[#f87171] text-[#8f887d] hover:text-[#f87171] cursor-pointer"
                    >
                      <Trash size={13} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Add Custom Directory Form */}
        <div className="bg-[#12110f] border border-[#f4f1ea]/10 rounded-xl p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
            <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#e2729b]">
              + Add Another Directory
            </span>
            <div className="flex gap-1.5 flex-wrap">
              {OPDS_PRESETS.map((p) => (
                <button
                  key={p.name}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className="bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-full px-2.5 py-0.5 font-mono-editorial text-[9px] text-[#c9c4ba] cursor-pointer"
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>

          <form onSubmit={handleAddDirectory} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Directory name (e.g. Feedbooks, My OPDS)"
              required
              className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />

            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as DirectoryKind)}
              className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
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
                    : 'http://shelfmark:8084'
              }
              required
              className="sm:col-span-2 bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[11.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />

            {(kind === 'readarr' || kind === 'shelfmark') && (
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="API Key (optional for Shelfmark, required for Readarr)"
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
                  className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="OPDS Password (optional)"
                  className="bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                />
              </>
            )}

            <div className="sm:col-span-2 flex justify-end">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer"
              >
                <Plus size={14} /> Add Directory
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Section 2: Kindle & Home Server Delivery */}
      <div>
        <div className="pb-4 border-b border-[#f4f1ea]/10 mb-5">
          <div className="font-mono-editorial text-[9px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            DELIVERY PIPELINE
          </div>
          <h3 className="font-serif-editorial italic font-normal text-[24px] text-[#f4f1ea] m-0">
            Kindle &amp; Calibre-Web-Automated
          </h3>
        </div>

        <form onSubmit={handleSaveDelivery} className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label className="block font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] text-[#8f887d] mb-1">
              Kindle Email (@kindle.com)
            </label>
            <input
              type="email"
              value={formSettings.kindleEmail}
              onChange={(e) => setFormSettings({ ...formSettings, kindleEmail: e.target.value })}
              placeholder="yourname_xyz@kindle.com"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label className="block font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] text-[#8f887d] mb-1">
              Calibre-Web-Automated Ingest Folder
            </label>
            <input
              type="text"
              value={formSettings.cwaIngestDir}
              onChange={(e) => setFormSettings({ ...formSettings, cwaIngestDir: e.target.value })}
              placeholder="/data/cwa-ingest"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[11.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label className="block font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] text-[#8f887d] mb-1">
              SMTP Host (Direct Send-to-Kindle)
            </label>
            <input
              type="text"
              value={formSettings.smtpHost}
              onChange={(e) => setFormSettings({ ...formSettings, smtpHost: e.target.value })}
              placeholder="smtp.gmail.com"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label className="block font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] text-[#8f887d] mb-1">
              SMTP Port
            </label>
            <input
              type="text"
              value={formSettings.smtpPort}
              onChange={(e) => setFormSettings({ ...formSettings, smtpPort: e.target.value })}
              placeholder="587"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label className="block font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] text-[#8f887d] mb-1">
              SMTP Username / Approved Sender Email
            </label>
            <input
              type="text"
              value={formSettings.smtpUser}
              onChange={(e) =>
                setFormSettings({ ...formSettings, smtpUser: e.target.value, smtpFrom: e.target.value })
              }
              placeholder="you@gmail.com"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div>
            <label className="block font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] text-[#8f887d] mb-1">
              SMTP App Password
            </label>
            <input
              type="password"
              value={formSettings.smtpPass}
              onChange={(e) => setFormSettings({ ...formSettings, smtpPass: e.target.value })}
              placeholder="App password"
              className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          </div>

          <div className="sm:col-span-2 flex items-center justify-between pt-2 flex-wrap gap-3">
            <label className="inline-flex items-center gap-2 text-[12.5px] text-[#c9c4ba] cursor-pointer">
              <input
                type="checkbox"
                checked={formSettings.autoSendKindle === 'true'}
                onChange={(e) =>
                  setFormSettings({ ...formSettings, autoSendKindle: e.target.checked ? 'true' : 'false' })
                }
                className="accent-[#e2729b]"
              />
              Auto-email fetched EPUBs directly to Kindle
            </label>

            <button
              type="submit"
              disabled={savingSettings}
              className="inline-flex items-center gap-1.5 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer"
            >
              <CheckCircle size={15} />
              {savingSettings ? 'Saving…' : 'Save Delivery Settings'}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
};

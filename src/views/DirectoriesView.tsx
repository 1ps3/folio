import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Broadcast,
  Check,
  CheckCircle,
  Copy,
  PaperPlaneTilt,
  PlugsConnected,
  Plus,
  ShieldCheck,
  Trash,
  UsersThree
} from '@phosphor-icons/react';
import { api } from '../api';
import { CLUB_ACCENT_SWATCHES } from '../components/ClubModals';
import { FolioSelect } from '../components/FolioSelect';
import type { FolioSelectOption } from '../components/FolioSelect';
import { errorText, isKindleConfigured } from '../format';
import { useArmedConfirmKey } from '../motion';
import type {
  AppSettings,
  ClubAuthConfig,
  ClubProfile,
  ClubSummary,
  DirectoryKind,
  DirectorySource,
  HealthInfo
} from '../types';

export interface DirectoriesViewProps {
  directories: DirectorySource[];
  settings: AppSettings;
  offline?: boolean;
  onRefreshDirectories: () => Promise<void>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onNotify: (msg: string) => void;
  /** Optional server health payload for accurate Kindle configured badge. */
  health?: HealthInfo | null;
  /** Optional Book Club profile & sync props. */
  clubProfile?: ClubProfile | null;
  clubAuthConfig?: ClubAuthConfig | null;
  clubs?: ClubSummary[];
  onClubProfileUpdated?: (profile: ClubProfile) => void;
  onOpenClub?: (clubId: string) => void;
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

const DIRECTORY_KIND_OPTIONS: ReadonlyArray<FolioSelectOption> = [
  {
    value: 'opds',
    label: 'Custom OPDS / Atom Feed URL',
    subtitle: 'OPDS / Atom catalog feed'
  },
  {
    value: 'local_folder',
    label: 'Local Server Folder Path',
    subtitle: 'Watch a folder on this server'
  },
  {
    value: 'shelfmark',
    label: 'Shelfmark Instance',
    subtitle: 'Catalog bridge'
  },
  {
    value: 'readarr',
    label: 'Readarr API',
    subtitle: 'Companion bridge'
  }
];

const cardClass =
  'bg-[#12110f]/75 border border-[#f4f1ea]/10 rounded-2xl p-4 sm:p-5 min-w-0 flex flex-col';

const inputClass =
  'w-full min-w-0 bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] placeholder:text-[#8c8579] focus:outline-none focus:border-[#e2729b] transition-colors';

const fieldLabelClass =
  'block font-mono-editorial text-[10px] uppercase tracking-[0.1em] text-[#968f84] mb-1';

export const DirectoriesView: React.FC<DirectoriesViewProps> = ({
  directories,
  settings,
  offline = false,
  onRefreshDirectories,
  onSaveSettings,
  onNotify,
  health,
  clubProfile,
  clubAuthConfig,
  clubs,
  onClubProfileUpdated,
  onOpenClub
}) => {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<DirectoryKind>('opds');
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const {
    arm: armDeleteDir,
    disarm: disarmDeleteDir,
    isArmed: isDeleteDirArmed,
    containerRef: deleteBtnRef
  } = useArmedConfirmKey<string, HTMLButtonElement>(4500);
  const togglingRef = useRef<Set<string>>(new Set());
  const deletingRef = useRef<Set<string>>(new Set());
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});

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

  // Book Club Profile & Sync state (hydrates gracefully even before App.tsx passes props)
  const [localProfile, setLocalProfile] = useState<ClubProfile | null>(null);
  const [localAuthConfig, setLocalAuthConfig] = useState<ClubAuthConfig | null>(null);
  const effectiveProfile = clubProfile !== undefined ? clubProfile : localProfile;
  const effectiveAuthConfig = clubAuthConfig !== undefined ? clubAuthConfig : localAuthConfig;

  const [profileNameDraft, setProfileNameDraft] = useState<string | null>(null);
  const [profileColorDraft, setProfileColorDraft] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const savingProfileRef = useRef(false);

  useEffect(() => {
    if (clubProfile !== undefined && clubAuthConfig !== undefined) return;
    let cancelled = false;
    api
      .getClubProfile()
      .then((res) => {
        if (cancelled) return;
        if (clubProfile === undefined) setLocalProfile(res.profile);
        if (clubAuthConfig === undefined) setLocalAuthConfig(res.authConfig);
      })
      .catch(() => {
        // Offline or not configured yet; leave defaults quietly.
      });
    return () => {
      cancelled = true;
    };
  }, [clubProfile, clubAuthConfig]);

  const displayNameValue = profileNameDraft ?? effectiveProfile?.display_name ?? '';
  const avatarColorValue =
    profileColorDraft ?? effectiveProfile?.avatar_color ?? CLUB_ACCENT_SWATCHES[0].color;
  const trimmedProfileName = displayNameValue.trim();
  const profileInitial = (trimmedProfileName[0] || 'R').toUpperCase();
  const profileDirty =
    profileNameDraft !== null ||
    profileColorDraft !== null ||
    !effectiveProfile;

  const handleSaveClubProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedProfileName || savingProfileRef.current || offline) return;
    savingProfileRef.current = true;
    setSavingProfile(true);
    setProfileError(null);
    try {
      const { profile } = await api.saveClubProfile({
        display_name: trimmedProfileName,
        avatar_color: avatarColorValue
      });
      setLocalProfile(profile);
      setProfileNameDraft(null);
      setProfileColorDraft(null);
      onClubProfileUpdated?.(profile);
      onNotify('Saved Book Club profile');
    } catch (err) {
      setProfileError(errorText(err, 'Could not save Book Club profile.'));
    } finally {
      savingProfileRef.current = false;
      setSavingProfile(false);
    }
  };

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
    if (offline || togglingRef.current.has(dir.id) || deletingRef.current.has(dir.id)) return;
    togglingRef.current.add(dir.id);
    setTogglingIds((prev) => {
      const next = new Set(prev);
      next.add(dir.id);
      return next;
    });
    try {
      await api.updateDirectory(dir.id, { enabled: dir.enabled ? 0 : 1 });
      await onRefreshDirectories();
    } catch (err) {
      onNotify(errorText(err, `Could not change ${dir.name}`));
    } finally {
      togglingRef.current.delete(dir.id);
      setTogglingIds((prev) => {
        if (!prev.has(dir.id)) return prev;
        const next = new Set(prev);
        next.delete(dir.id);
        return next;
      });
    }
  };

  const handleTest = async (dir: DirectorySource) => {
    if (offline || testingIds.has(dir.id)) return;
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
    if (offline || deletingRef.current.has(dir.id) || togglingRef.current.has(dir.id)) return;
    if (!isDeleteDirArmed(dir.id)) {
      armDeleteDir(dir.id);
      return;
    }
    disarmDeleteDir();
    deletingRef.current.add(dir.id);
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.add(dir.id);
      return next;
    });
    try {
      await api.deleteDirectory(dir.id);
      onNotify(`Removed ${dir.name}`);
      await onRefreshDirectories();
    } catch (err) {
      onNotify(errorText(err, `Could not remove ${dir.name}`));
    } finally {
      deletingRef.current.delete(dir.id);
      setDeletingIds((prev) => {
        if (!prev.has(dir.id)) return prev;
        const next = new Set(prev);
        next.delete(dir.id);
        return next;
      });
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

  const enabledCount = directories.filter((d) => d.enabled).length;
  const kindleReady = isKindleConfigured(formSettings, health);
  const joinedClubs = clubs ?? [];
  const sharedPacingCount = joinedClubs.filter((c) => c.share_progress).length;

  return (
    <section className="folio-page">
      <header className="folio-page-header">
        <div>
          <div className="folio-eyebrow">SOURCES, DELIVERY &amp; SYNC</div>
          <h1 className="folio-page-title">
            Directories &amp;{' '}
            <em className="font-serif-editorial italic font-normal text-[#e2729b]">settings.</em>
          </h1>
        </div>
      </header>

      {/* 2-Column Desktop Bento Grid (>= 1180px), Single Column on Narrow/Mobile */}
      <div className="grid grid-cols-1 min-[1180px]:grid-cols-2 gap-6 items-start">
        {/* LEFT COLUMN: Search Directories + OPDS 1.2 Catalog Feed */}
        <div className="flex flex-col gap-6 min-w-0">
          {/* Card 1: Search Directories */}
          <div className={cardClass}>
            <div className="flex items-start justify-between gap-3 pb-3.5 border-b border-[#f4f1ea]/10 mb-1 flex-wrap">
              <div className="min-w-0">
                <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
                  MULTI-SOURCE SEARCH ENGINE
                </div>
                <h2 className="font-serif-editorial italic font-normal text-[23px] leading-tight text-[#f4f1ea] m-0">
                  Search directories
                </h2>
                <p className="text-[12.5px] text-[#968f84] mt-1.5 mb-0">
                  Add OPDS catalogs, local folders, Shelfmark, or Readarr. Enabled sources appear immediately in Dig Next.
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#1e1d1b] border border-[#f4f1ea]/10 font-mono-editorial text-[10.5px] text-[#c9c4ba] whitespace-nowrap shrink-0">
                <span
                  className={`w-1.5 h-1.5 rounded-full ${enabledCount > 0 ? 'bg-[#7fa886]' : 'bg-[#8c8579]'}`}
                />
                {enabledCount} active
              </span>
            </div>

            <div className="flex flex-col divide-y divide-[#f4f1ea]/10 mb-5">
              {directories.map((dir) => {
                const tr = testResults[dir.id];
                const isToggling = togglingIds.has(dir.id);
                const isDeleting = deletingIds.has(dir.id);
                const armed = isDeleteDirArmed(dir.id);
                return (
                  <div
                    key={dir.id}
                    className="py-3.5 flex flex-col gap-2.5 2xl:flex-row 2xl:items-center 2xl:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-[13.5px] text-[#f4f1ea] break-words">
                          {dir.name}
                        </span>
                        <span className="font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] px-2 py-0.5 rounded-full bg-[#1e1d1b] text-[#e2729b] shrink-0">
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
                          className={`font-mono-editorial text-[11px] mt-1 break-words ${
                            tr.ok ? 'text-[#86efac]' : 'text-[#f87171]'
                          }`}
                        >
                          {tr.ok ? '✓ ' : '✕ '}
                          {tr.message}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                      <button
                        type="button"
                        onClick={() => handleTest(dir)}
                        disabled={testingIds.has(dir.id) || isDeleting || offline}
                        title={offline ? 'Connect to the server to test directories' : undefined}
                        className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 rounded-md px-3 md:px-2.5 py-2 md:py-1.5 font-mono-editorial text-[11px] text-[#c9c4ba] cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 disabled:cursor-default"
                      >
                        <PlugsConnected size={12} />
                        {testingIds.has(dir.id) ? 'Testing…' : 'Test'}
                      </button>

                      <button
                        type="button"
                        onClick={() => handleToggle(dir)}
                        disabled={isToggling || isDeleting || offline}
                        title={offline ? 'Connect to the server to change directories' : undefined}
                        aria-pressed={Boolean(dir.enabled)}
                        className={`touch-target min-h-11 md:min-h-0 font-mono-editorial text-[11px] px-3 md:px-2.5 py-2 md:py-1.5 rounded-md border cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 disabled:cursor-default ${
                          dir.enabled
                            ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                            : 'bg-transparent border-[#f4f1ea]/15 text-[#8c8579] hover:text-[#c9c4ba]'
                        }`}
                      >
                        {isToggling ? 'Saving…' : dir.enabled ? 'Enabled' : 'Paused'}
                      </button>

                      {!dir.built_in && (
                        <>
                          <button
                            ref={armed ? deleteBtnRef : undefined}
                            type="button"
                            onClick={() => handleDelete(dir)}
                            disabled={isDeleting || isToggling || offline}
                            title={
                              offline
                                ? 'Connect to the server to remove directories'
                                : armed
                                  ? 'Tap again to remove this directory'
                                  : 'Remove directory'
                            }
                            aria-label={armed ? `Confirm removing ${dir.name}` : `Remove ${dir.name}`}
                            className={`touch-target-sq min-h-11 min-w-11 md:min-h-0 md:min-w-0 inline-flex items-center justify-center gap-1 rounded-md border cursor-pointer transition-colors whitespace-nowrap disabled:opacity-45 disabled:cursor-default ${
                              armed
                                ? 'px-3 md:px-2.5 py-2 md:py-1.5 bg-[#a8385f] border-[#e2729b] text-[#f4f1ea] font-mono-editorial text-[11px]'
                                : 'p-2 md:p-1.5 bg-transparent border-[#f4f1ea]/10 hover:border-[#f87171] text-[#968f84] hover:text-[#f87171]'
                            }`}
                          >
                            <Trash size={13} />
                            {armed && <span>{isDeleting ? 'Removing…' : 'Remove?'}</span>}
                          </button>
                          {armed && !isDeleting && (
                            <button
                              type="button"
                              onClick={disarmDeleteDir}
                              className="touch-target min-h-11 md:min-h-0 font-mono-editorial text-[10.5px] px-3 md:px-2 py-2 md:py-1.5 rounded-md bg-transparent border border-[#f4f1ea]/12 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer whitespace-nowrap"
                            >
                              Cancel
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Add Custom Directory Form */}
            <div className="bg-[#171614]/85 border border-[#f4f1ea]/10 rounded-xl p-3.5 sm:p-4">
              <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                <span className="font-mono-editorial text-[10.5px] tracking-[0.12em] uppercase text-[#e2729b]">
                  + Add Another Directory
                </span>
                <div className="flex gap-1.5 flex-wrap">
                  {OPDS_PRESETS.map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      disabled={offline}
                      onClick={() => applyPreset(p)}
                      className="touch-target min-h-11 md:min-h-0 bg-[#1e1d1b] hover:bg-[#262421] disabled:opacity-45 disabled:cursor-default border border-[#f4f1ea]/10 rounded-full px-3 md:px-2.5 py-1 md:py-0.5 font-mono-editorial text-[10px] text-[#c9c4ba] cursor-pointer transition-colors"
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>

              <form onSubmit={handleAddDirectory} className="grid grid-cols-1 2xl:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Directory name (e.g. Calibre-Web)"
                  aria-label="Directory name"
                  maxLength={80}
                  required
                  className={inputClass}
                />

                <FolioSelect
                  variant="default"
                  size="sm"
                  value={kind}
                  disabled={addingDirectory || offline}
                  onChange={(next) => setKind(next as DirectoryKind)}
                  options={DIRECTORY_KIND_OPTIONS}
                  ariaLabel="Directory kind"
                  menuMinWidth={240}
                />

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
                  className={`2xl:col-span-2 ${inputClass} font-mono-editorial text-[11.5px]`}
                />

                {(kind === 'readarr' || kind === 'shelfmark') && (
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="API Key (optional for Shelfmark, required for Readarr)"
                    aria-label="API key"
                    autoComplete="new-password"
                    className={`2xl:col-span-2 ${inputClass} font-mono-editorial text-[11.5px]`}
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
                      className={inputClass}
                    />
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="OPDS Password (optional)"
                      aria-label="OPDS password"
                      autoComplete="new-password"
                      className={inputClass}
                    />
                  </>
                )}

                <div className="2xl:col-span-2 flex justify-end pt-1">
                  <button
                    type="submit"
                    disabled={addingDirectory || offline}
                    title={offline ? 'Connect to the server to add directories' : undefined}
                    className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-default"
                  >
                    <Plus size={14} /> {addingDirectory ? 'Adding…' : offline ? 'Unavailable offline' : 'Add Directory'}
                  </button>
                </div>
              </form>
            </div>
          </div>

          {/* Card 2: OPDS 1.2 Catalog Feed */}
          <div className={cardClass}>
            <div className="pb-3.5 border-b border-[#f4f1ea]/10 mb-4">
              <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
                SHARE YOUR LIBRARY
              </div>
              <h2 className="font-serif-editorial italic font-normal text-[23px] leading-tight text-[#f4f1ea] m-0">
                OPDS 1.2 Catalog Feed
              </h2>
              <p className="text-[12.5px] text-[#968f84] mt-1.5 mb-0">
                Browse and download your stored EPUBs &amp; PDFs directly from KOReader, Kobo, Boox, PocketBook, or Moon+ Reader.
              </p>
            </div>

            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 font-mono-editorial text-[10.5px] tracking-[0.1em] uppercase text-[#86efac]">
                  <Broadcast size={14} />
                  OPDS 1.2 Catalog Live
                </div>
                <span className="font-mono-editorial text-[10px] text-[#8c8579]">
                  Uses HTTP Basic Auth when FOLIO_PASSWORD is set
                </span>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <code className="flex-1 min-w-[min(200px,100%)] bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[11.5px] text-[#f4f1ea] truncate">
                  {opdsUrl}
                </code>
                <button
                  type="button"
                  onClick={handleCopyOpds}
                  className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 rounded-lg px-3.5 py-2 font-mono-editorial text-[11px] text-[#f4f1ea] cursor-pointer shrink-0 transition-colors whitespace-nowrap"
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
        </div>

        {/* RIGHT COLUMN: Kindle Delivery (SMTP & CWA) + Book Club Profile & Sync Settings */}
        <div className="flex flex-col gap-6 min-w-0">
          {/* Card 3: Kindle Delivery (SMTP & CWA) */}
          <div className={cardClass}>
            <div className="flex items-start justify-between gap-3 pb-3.5 border-b border-[#f4f1ea]/10 mb-4 flex-wrap">
              <div className="min-w-0">
                <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
                  DELIVERY PIPELINE
                </div>
                <h2 className="font-serif-editorial italic font-normal text-[23px] leading-tight text-[#f4f1ea] m-0">
                  Kindle Delivery
                </h2>
                <p className="text-[12.5px] text-[#968f84] mt-1 mb-0">
                  Direct SMTP to @kindle.com or handoff into Calibre-Web-Automated.
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#1e1d1b] border border-[#f4f1ea]/10 font-mono-editorial text-[10.5px] text-[#c9c4ba] whitespace-nowrap shrink-0">
                <span
                  className={`w-1.5 h-1.5 rounded-full ${kindleReady ? 'bg-[#7fa886]' : 'bg-[#8c8579]'}`}
                />
                {kindleReady ? 'Configured' : 'Not set'}
              </span>
            </div>

            <form onSubmit={handleSaveDelivery} className="grid grid-cols-1 2xl:grid-cols-2 gap-3">
              <div>
                <label htmlFor="settings-kindleEmail" className={fieldLabelClass}>
                  Kindle Email (@kindle.com)
                </label>
                <input
                  id="settings-kindleEmail"
                  type="email"
                  value={formSettings.kindleEmail}
                  onChange={(e) => editSettings({ kindleEmail: e.target.value })}
                  placeholder="yourname_xyz@kindle.com"
                  className={inputClass}
                />
              </div>

              <div>
                <label htmlFor="settings-cwaIngestDir" className={fieldLabelClass}>
                  CWA Ingest Folder
                </label>
                <input
                  id="settings-cwaIngestDir"
                  type="text"
                  value={formSettings.cwaIngestDir}
                  onChange={(e) => editSettings({ cwaIngestDir: e.target.value })}
                  placeholder="/data/cwa-ingest"
                  className={`${inputClass} font-mono-editorial text-[11.5px]`}
                />
              </div>

              <div>
                <label htmlFor="settings-smtpHost" className={fieldLabelClass}>
                  SMTP Host
                </label>
                <input
                  id="settings-smtpHost"
                  type="text"
                  value={formSettings.smtpHost}
                  onChange={(e) => editSettings({ smtpHost: e.target.value })}
                  placeholder="smtp.gmail.com"
                  className={inputClass}
                />
              </div>

              <div>
                <label htmlFor="settings-smtpPort" className={fieldLabelClass}>
                  SMTP Port
                </label>
                <input
                  id="settings-smtpPort"
                  type="text"
                  value={formSettings.smtpPort}
                  inputMode="numeric"
                  onChange={(e) => editSettings({ smtpPort: e.target.value })}
                  placeholder="587"
                  className={`${inputClass} font-mono-editorial text-[12px]`}
                />
              </div>

              <div>
                <label htmlFor="settings-smtpUser" className={fieldLabelClass}>
                  SMTP Username / Sender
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
                  className={inputClass}
                />
              </div>

              <div>
                <label htmlFor="settings-smtpPass" className={fieldLabelClass}>
                  SMTP App Password
                </label>
                <input
                  id="settings-smtpPass"
                  type="password"
                  value={formSettings.smtpPass}
                  autoComplete="new-password"
                  onChange={(e) => editSettings({ smtpPass: e.target.value })}
                  placeholder="App password"
                  className={inputClass}
                />
              </div>

              <div className="2xl:col-span-2">
                <button
                  type="button"
                  onClick={() => setSmtpFromToggled(!smtpFromOpen)}
                  aria-expanded={smtpFromOpen}
                  className="touch-target min-h-11 md:min-h-0 inline-flex items-center bg-transparent border-0 p-0 py-1 font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  {smtpFromOpen
                    ? '▾ Hide separate sender address (From)'
                    : '▸ Use a separate approved sender address (From)'}
                </button>
                {smtpFromOpen && (
                  <div className="mt-2">
                    <label htmlFor="settings-smtpFrom" className={fieldLabelClass}>
                      SMTP From Address (Optional)
                    </label>
                    <input
                      id="settings-smtpFrom"
                      type="email"
                      value={formSettings.smtpFrom}
                      onChange={(e) => editSettings({ smtpFrom: e.target.value })}
                      placeholder={formSettings.smtpUser || 'approved-sender@example.com'}
                      className={inputClass}
                    />
                    <p className="m-0 mt-1 text-[11.5px] text-[#8c8579]">
                      Only needed if your SMTP username differs from the sender approved in your Amazon Kindle settings.
                    </p>
                  </div>
                )}
              </div>

              <div className="2xl:col-span-2 flex flex-col gap-3 pt-2 border-t border-[#f4f1ea]/10 mt-1">
                <label className="inline-flex items-center gap-2 text-[12.5px] text-[#c9c4ba] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formSettings.autoSendKindle === 'true'}
                    onChange={(e) => editSettings({ autoSendKindle: e.target.checked ? 'true' : 'false' })}
                    className="accent-[#e2729b]"
                  />
                  Auto-email fetched EPUBs directly to Kindle
                </label>

                <div className="flex items-center justify-end gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={handleTestKindle}
                    disabled={testingKindle || savingSettings || offline}
                    title={offline ? 'Connect to the server to send a test email' : undefined}
                    className="touch-target min-h-11 md:min-h-0 inline-flex items-center justify-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 text-[#f4f1ea] text-[12px] font-medium px-3.5 py-2 rounded-lg cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-default whitespace-nowrap"
                  >
                    <PaperPlaneTilt size={14} />
                    {testingKindle ? 'Sending…' : hasUnsaved ? 'Save & send test' : 'Send test to Kindle'}
                  </button>
                  <button
                    type="submit"
                    disabled={savingSettings || testingKindle || offline}
                    title={offline ? 'Connect to the server to save settings' : undefined}
                    className="touch-target min-h-11 md:min-h-0 inline-flex items-center justify-center gap-1.5 bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12px] font-medium px-3.5 py-2 rounded-lg border-0 cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-default whitespace-nowrap"
                  >
                    <CheckCircle size={14} />
                    {savingSettings ? 'Saving…' : offline ? 'Offline' : 'Save Delivery'}
                  </button>
                </div>
              </div>

              {kindleTest && (
                <p
                  role={kindleTest.ok ? undefined : 'alert'}
                  className={`2xl:col-span-2 m-0 text-[12.5px] leading-relaxed break-words ${
                    kindleTest.ok ? 'text-[#86efac]' : 'text-[#f87171]'
                  }`}
                >
                  {kindleTest.ok ? '✓ ' : '✕ '}
                  {kindleTest.message}
                </p>
              )}
            </form>
          </div>

          {/* Card 4: Book Club Profile & Sync Settings */}
          <div className={cardClass}>
            <div className="flex items-start justify-between gap-3 pb-3.5 border-b border-[#f4f1ea]/10 mb-4 flex-wrap">
              <div className="min-w-0">
                <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
                  BOOK CLUBS &amp; IDENTITY
                </div>
                <h2 className="font-serif-editorial italic font-normal text-[23px] leading-tight text-[#f4f1ea] m-0">
                  Book Club Profile &amp; Sync
                </h2>
                <p className="text-[12.5px] text-[#8f887d] mt-1 mb-0">
                  Customize how you appear across shared reading spaces and review club pacing sync.
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#1e1d1b] border border-[#f4f1ea]/10 font-mono-editorial text-[10.5px] text-[#c9c4ba] whitespace-nowrap shrink-0">
                <UsersThree size={13} className="text-[#e2729b]" />
                {joinedClubs.length} {joinedClubs.length === 1 ? 'club' : 'clubs'}
              </span>
            </div>

            <form onSubmit={handleSaveClubProfile} className="flex flex-col gap-4">
              {/* Reader Avatar Preview + Display Name */}
              <div className="flex items-center gap-3 p-3 rounded-xl bg-[#171614] border border-[#f4f1ea]/10">
                <div
                  className="w-10 h-10 rounded-full grid place-items-center font-serif-editorial italic text-[18px] text-[#171614] font-semibold shrink-0 transition-colors"
                  style={{ backgroundColor: avatarColorValue }}
                >
                  {profileInitial}
                </div>
                <div className="min-w-0 flex-1">
                  <label htmlFor="settings-club-name" className={fieldLabelClass}>
                    Reader display name
                  </label>
                  <input
                    id="settings-club-name"
                    type="text"
                    maxLength={60}
                    required
                    value={displayNameValue}
                    disabled={savingProfile}
                    onChange={(e) => setProfileNameDraft(e.target.value)}
                    placeholder="How your club knows you…"
                    className={inputClass}
                  />
                </div>
              </div>

              {/* Avatar Spine-Color Swatch Picker */}
              <div className="flex flex-col gap-2" role="radiogroup" aria-label="Book Club avatar cloth">
                <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                  Avatar spine color
                </span>
                <div className="flex items-center gap-0.5 md:gap-2 flex-wrap">
                  {CLUB_ACCENT_SWATCHES.map((swatch) => {
                    const selected = avatarColorValue.toLowerCase() === swatch.color.toLowerCase();
                    return (
                      <button
                        key={swatch.color}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={swatch.name}
                        title={swatch.name}
                        disabled={savingProfile}
                        onClick={() => setProfileColorDraft(swatch.color)}
                        className="touch-target-sq w-11 h-11 md:w-7 md:h-7 grid place-items-center bg-transparent border-0 p-0 cursor-pointer rounded-full"
                      >
                        <span
                          className={`w-7 h-7 rounded-full grid place-items-center border-2 transition-transform ${
                            selected
                              ? 'border-[#f4f1ea] scale-110'
                              : 'border-transparent hover:scale-105 opacity-85 hover:opacity-100'
                          }`}
                          style={{ backgroundColor: swatch.color }}
                        >
                          {selected && <Check size={12} weight="bold" className="text-[#171614]" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {profileError && (
                <div
                  role="alert"
                  className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
                >
                  {profileError}
                </div>
              )}

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-mono-editorial text-[10.5px] text-[#6f6a62]">
                  {effectiveProfile ? 'Profile active on this device' : 'Set a display name to join or host clubs'}
                </span>
                <button
                  type="submit"
                  disabled={offline || !trimmedProfileName || savingProfile || (!profileDirty && Boolean(effectiveProfile))}
                  title={offline ? 'Connect to the server to update your Book Club profile' : undefined}
                  className="touch-target min-h-11 md:min-h-0 inline-flex items-center justify-center gap-1.5 bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12px] font-medium px-3.5 py-2 rounded-lg border-0 cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  <CheckCircle size={14} />
                  {savingProfile ? 'Saving…' : offline ? 'Offline' : effectiveProfile ? 'Save Profile' : 'Create Profile'}
                </button>
              </div>
            </form>

            {/* Auth Mode Status */}
            <div className="mt-4 pt-4 border-t border-[#f4f1ea]/10 flex items-start gap-2.5">
              <ShieldCheck size={16} className="text-[#7fa886] shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono-editorial text-[10.5px] uppercase tracking-[0.08em] text-[#f4f1ea]">
                    {effectiveAuthConfig?.proxyIdentityActive
                      ? 'Reverse-Proxy OAuth Active'
                      : 'Local Self-Hosted Identity'}
                  </span>
                  {(effectiveAuthConfig?.googleEnabled || effectiveAuthConfig?.appleEnabled) &&
                    !effectiveAuthConfig.proxyIdentityActive && (
                      <span className="font-mono-editorial text-[9.5px] px-2 py-0.5 rounded-full bg-[#1e1d1b] text-[#e2729b]">
                        {[
                          effectiveAuthConfig.googleEnabled && 'Google',
                          effectiveAuthConfig.appleEnabled && 'Apple'
                        ]
                          .filter(Boolean)
                          .join(' / ')}{' '}
                        ready
                      </span>
                    )}
                </div>
                <p className="text-[12px] text-[#8f887d] m-0 mt-0.5 leading-relaxed">
                  {effectiveAuthConfig?.proxyIdentityActive
                    ? 'Your identity is signed in through your trusted reverse proxy headers.'
                    : 'Signed privately with an HttpOnly cookie on this Folio server—no third-party account required.'}
                </p>
              </div>
            </div>

            {/* Joined Clubs & Progress Sync Summary */}
            <div className="mt-4 pt-4 border-t border-[#f4f1ea]/10">
              <div className="flex items-center justify-between gap-2 mb-2.5 flex-wrap">
                <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                  Joined clubs &amp; pacing sync
                </span>
                {joinedClubs.length > 0 && (
                  <span className="font-mono-editorial text-[10px] text-[#6f6a62]">
                    {sharedPacingCount} of {joinedClubs.length} sharing progress
                  </span>
                )}
              </div>

              {joinedClubs.length === 0 ? (
                <p className="m-0 font-serif-editorial italic text-[13px] text-[#6f6a62]">
                  No clubs joined yet. Use the space switcher in the sidebar to start a book club or join with an invite link.
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {joinedClubs.map((club) => (
                    <div
                      key={club.id}
                      className="flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-[#171614] border border-[#f4f1ea]/10 min-w-0"
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: club.accent_color || '#e2729b' }}
                        />
                        <span className="text-[12.5px] font-medium text-[#f4f1ea] truncate">
                          {club.name}
                        </span>
                        {club.role === 'host' && (
                          <span className="font-mono-editorial text-[9px] uppercase tracking-[0.08em] px-1.5 py-0.5 rounded bg-[#1e1d1b] text-[#e2729b] shrink-0">
                            Host
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`font-mono-editorial text-[10px] whitespace-nowrap ${
                            club.share_progress ? 'text-[#7fa886]' : 'text-[#6f6a62]'
                          }`}
                        >
                          {club.share_progress ? `Sync · ${club.my_progress}%` : 'Private pacing'}
                        </span>
                        {onOpenClub && (
                          <button
                            type="button"
                            onClick={() => onOpenClub(club.id)}
                            aria-label={`Open ${club.name}`}
                            className="touch-target-sq w-11 h-11 md:w-6 md:h-6 rounded-md grid place-items-center bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                          >
                            <ArrowRight size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};

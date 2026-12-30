import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowsClockwise,
  Check,
  Copy,
  MagnifyingGlass,
  PencilSimple,
  Trash,
  X
} from '@phosphor-icons/react';
import { api } from '../api';
import { CLOTHS } from '../cover';
import { useDialogFocus } from '../dialog';
import { clubInviteUrl, errorText } from '../format';
import type {
  Book,
  ClubAuthConfig,
  ClubDetail,
  ClubPick,
  ClubPoll,
  ClubProfile,
  ClubSummary,
  SearchResult
} from '../types';
import { FolioSelect, type FolioSelectOption } from './FolioSelect';

/** Folio warm cloth accent swatches for Book Clubs & reader avatars. */
export const CLUB_ACCENT_SWATCHES: ReadonlyArray<{ name: string; color: string }> = [
  { name: 'Rosewood', color: '#e2729b' },
  { name: 'Oxblood', color: '#c45452' },
  { name: 'Terracotta', color: '#d47c54' },
  { name: 'Ochre', color: '#d4a854' },
  { name: 'Sage', color: '#7fa886' },
  { name: 'Teal', color: '#5c9ea6' },
  { name: 'Slate', color: '#7b93b8' },
  { name: 'Plum', color: '#a87bb8' }
];

const labelClass = 'font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#6f6a62]';
const fieldClass =
  'w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-xl px-3 py-2 text-[13px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none focus:border-[#e2729b] transition-colors';

function bookToClubPick(book: Book): ClubPick {
  return {
    title: book.title,
    author: book.author,
    cover_url: book.cover_url,
    spine_color: book.spine_color || '#7d1d1c',
    spine_dark: book.spine_dark || '#430d0c',
    isbn: book.isbn || undefined,
    year: book.year || undefined,
    pages: book.pages || undefined,
    source_name: book.source_name || undefined,
    book_id: book.id
  };
}

/** Extracts a bare invite code whether the user typed a code or pasted a full #/join/CODE URL. */
function extractInviteCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const joinMatch = trimmed.match(/(?:#\/|\/)join\/([^/?#\s]+)/i);
  if (joinMatch && joinMatch[1]) {
    try {
      return decodeURIComponent(joinMatch[1]).trim().toUpperCase();
    } catch {
      return joinMatch[1].trim().toUpperCase();
    }
  }
  return trimmed.replace(/\s+/g, '').toUpperCase();
}

interface ModalShellProps {
  eyebrow: string;
  title: string;
  maxWidthClass?: string;
  busy?: boolean;
  onClose: () => void;
  children: React.ReactNode;
}

const ClubModalShell: React.FC<ModalShellProps> = ({
  eyebrow,
  title,
  maxWidthClass = 'sm:max-w-[480px]',
  busy = false,
  onClose,
  children
}) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(dialogRef);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        if (e.defaultPrevented || dialogRef.current?.inert || dialogRef.current?.closest('[inert]')) return;
        if (document.querySelector('[data-folio-select-listbox]')) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`w-full ${maxWidthClass} max-h-[90dvh] overflow-y-auto bg-[#171614] border border-[#f4f1ea]/14 rounded-t-2xl sm:rounded-2xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] sm:pb-5 shadow-2xl focus:outline-none`}
      >
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#f4f1ea]/10">
          <div>
            <div className="font-mono-editorial text-[9.5px] tracking-[0.14em] uppercase text-[#6f6a62]">
              {eyebrow}
            </div>
            <h3 id={titleId} className="font-serif-editorial italic text-[22px] text-[#f4f1ea] m-0">
              {title}
            </h3>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Close"
            className="touch-target-sq w-11 h-11 md:w-8 md:h-8 rounded-full grid place-items-center bg-[#f4f1ea]/[0.05] hover:bg-[#f4f1ea]/[0.1] border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
};

interface SwatchPickerProps {
  label: string;
  value: string;
  disabled?: boolean;
  onChange: (hex: string) => void;
}

const AccentSwatchPicker: React.FC<SwatchPickerProps> = ({
  label,
  value,
  disabled = false,
  onChange
}) => (
  <div className="flex flex-col gap-2" role="radiogroup" aria-label={label}>
    <span className={labelClass}>{label}</span>
    <div className="flex items-center gap-0.5 md:gap-2 flex-wrap">
      {CLUB_ACCENT_SWATCHES.map((swatch) => {
        const selected = value.toLowerCase() === swatch.color.toLowerCase();
        return (
          <button
            key={swatch.color}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={swatch.name}
            title={swatch.name}
            disabled={disabled}
            onClick={() => onChange(swatch.color)}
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
);

/* ══════════════════════════════════════════════════
   1. ClubProfileModal
══════════════════════════════════════════════════ */
export interface ClubProfileModalProps {
  initialProfile: ClubProfile | null;
  authConfig?: ClubAuthConfig | null;
  onSaved: (profile: ClubProfile) => void;
  onClose: () => void;
}

export const ClubProfileModal: React.FC<ClubProfileModalProps> = ({
  initialProfile,
  authConfig = null,
  onSaved,
  onClose
}) => {
  const [displayName, setDisplayName] = useState(initialProfile?.display_name ?? '');
  const [avatarColor, setAvatarColor] = useState(
    initialProfile?.avatar_color || CLUB_ACCENT_SWATCHES[0].color
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const trimmed = displayName.trim();
  const initialLetter = (trimmed[0] || 'R').toUpperCase();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmed || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const { profile } = await api.saveClubProfile({
        display_name: trimmed,
        avatar_color: avatarColor
      });
      onSaved(profile);
    } catch (err) {
      setError(errorText(err, 'Could not save your reader profile.'));
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <ClubModalShell
      eyebrow="BOOK CLUB IDENTITY"
      title={initialProfile ? 'Edit reader profile' : 'Your reader profile'}
      busy={saving}
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <div className="flex items-center gap-3 p-3 rounded-xl bg-[#12110f] border border-[#f4f1ea]/10">
          <div
            className="w-10 h-10 rounded-full grid place-items-center font-serif-editorial italic text-[18px] text-[#171614] font-semibold shrink-0"
            style={{ backgroundColor: avatarColor }}
          >
            {initialLetter}
          </div>
          <div className="min-w-0">
            <div className="text-[14px] font-medium text-[#f4f1ea] truncate">
              {trimmed || 'Reader'}
            </div>
            <div className="font-mono-editorial text-[10px] text-[#8f887d] truncate">
              {authConfig?.proxyIdentityActive
                ? 'Synced with server sign-in'
                : 'Stored privately on this Folio server'}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="club-profile-name" className={labelClass}>
            Display name
          </label>
          <input
            id="club-profile-name"
            type="text"
            required
            maxLength={60}
            autoFocus
            value={displayName}
            disabled={saving}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="How your club knows you…"
            className={fieldClass}
          />
        </div>

        <AccentSwatchPicker
          label="Avatar cloth"
          value={avatarColor}
          disabled={saving}
          onChange={setAvatarColor}
        />

        {(authConfig?.googleEnabled || authConfig?.appleEnabled) && !authConfig.proxyIdentityActive && (
          <p className="m-0 font-mono-editorial text-[10px] text-[#8f887d] leading-relaxed">
            Optional reverse-proxy sign-in (
            {[authConfig.googleEnabled && 'Google', authConfig.appleEnabled && 'Apple']
              .filter(Boolean)
              .join(' / ')}
            ) is also enabled on this server.
          </p>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#f4f1ea]/10">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border border-[#f4f1ea]/12 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!trimmed || saving}
            className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {saving ? 'Saving…' : initialProfile ? 'Save profile' : 'Continue'}
          </button>
        </div>
      </form>
    </ClubModalShell>
  );
};

/* ══════════════════════════════════════════════════
   2. CreateClubModal
══════════════════════════════════════════════════ */
export interface CreateClubModalProps {
  books: Book[];
  onCreated: (detail: ClubDetail) => void;
  onClose: () => void;
}

export const CreateClubModal: React.FC<CreateClubModalProps> = ({
  books,
  onCreated,
  onClose
}) => {
  const [name, setName] = useState('');
  const [accentColor, setAccentColor] = useState(CLUB_ACCENT_SWATCHES[0].color);
  const [pickBookId, setPickBookId] = useState('');
  const [meetingAt, setMeetingAt] = useState('');
  const [checkpointLabel, setCheckpointLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const trimmedName = name.trim();
  const chosenBook = pickBookId ? books.find((b) => b.id === pickBookId) ?? null : null;
  const pickOptions = useMemo<FolioSelectOption[]>(
    () => [
      { value: '', label: 'None (pick later)' },
      ...books.map((b) => ({
        value: b.id,
        label: b.title,
        subtitle: b.author || undefined,
        dot: b.spine_color || undefined
      }))
    ],
    [books]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedName || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const detail = await api.createClub({
        name: trimmedName,
        accent_color: accentColor,
        current_pick: chosenBook ? bookToClubPick(chosenBook) : null,
        meeting_at: meetingAt.trim(),
        checkpoint_label: checkpointLabel.trim()
      });
      onCreated(detail);
    } catch (err) {
      setError(errorText(err, 'Could not create that book club.'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <ClubModalShell
      eyebrow="NEW SPACE"
      title="Start a book club"
      busy={submitting}
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="create-club-name" className={labelClass}>
            Club name
          </label>
          <input
            id="create-club-name"
            type="text"
            required
            maxLength={80}
            autoFocus
            value={name}
            disabled={submitting}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Sunday Night Fiction"
            className={fieldClass}
          />
        </div>

        <AccentSwatchPicker
          label="Club accent"
          value={accentColor}
          disabled={submitting}
          onChange={setAccentColor}
        />

        <div className="flex flex-col gap-1.5">
          <label id="create-club-pick-label" htmlFor="create-club-pick" className={labelClass}>
            First book pick (optional)
          </label>
          <FolioSelect
            id="create-club-pick"
            ariaLabelledBy="create-club-pick-label"
            variant="default"
            value={pickBookId}
            disabled={submitting}
            onChange={(val) => setPickBookId(val)}
            options={pickOptions}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="create-club-meeting" className={labelClass}>
              Next meeting (optional)
            </label>
            <input
              id="create-club-meeting"
              type="text"
              maxLength={80}
              value={meetingAt}
              disabled={submitting}
              onChange={(e) => setMeetingAt(e.target.value)}
              placeholder="Sun, May 10 · 6 PM"
              className={fieldClass}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="create-club-checkpoint" className={labelClass}>
              Checkpoint (optional)
            </label>
            <input
              id="create-club-checkpoint"
              type="text"
              maxLength={120}
              value={checkpointLabel}
              disabled={submitting}
              onChange={(e) => setCheckpointLabel(e.target.value)}
              placeholder="Through Chapter 8"
              className={fieldClass}
            />
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#f4f1ea]/10">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border border-[#f4f1ea]/12 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!trimmedName || submitting}
            className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {submitting ? 'Creating…' : 'Create club'}
          </button>
        </div>
      </form>
    </ClubModalShell>
  );
};

/* ══════════════════════════════════════════════════
   3. JoinClubModal
══════════════════════════════════════════════════ */
export interface JoinClubModalProps {
  initialCode?: string;
  onJoined: (detail: ClubDetail) => void;
  onClose: () => void;
}

export const JoinClubModal: React.FC<JoinClubModalProps> = ({
  initialCode = '',
  onJoined,
  onClose
}) => {
  const [rawInput, setRawInput] = useState(initialCode);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const parsedCode = extractInviteCode(rawInput);
  const pastedLink = /join\//i.test(rawInput);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsedCode || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const detail = await api.joinClub(parsedCode);
      onJoined(detail);
    } catch (err) {
      setError(errorText(err, 'Could not join with that invite code.'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <ClubModalShell
      eyebrow="INVITE CODE"
      title="Join a book club"
      busy={submitting}
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="join-club-code" className={labelClass}>
            Invite link or code
          </label>
          <input
            id="join-club-code"
            type="text"
            required
            autoFocus
            value={rawInput}
            disabled={submitting}
            onChange={(e) => setRawInput(e.target.value)}
            placeholder="Paste #/join/CODE link or enter 8-letter code…"
            className={`${fieldClass} font-mono-editorial tracking-[0.04em]`}
          />
          {pastedLink && parsedCode && (
            <div className="font-mono-editorial text-[10.5px] text-[#8f887d]">
              Invite code detected:{' '}
              <span className="text-[#e2729b] font-semibold tracking-[0.1em]">{parsedCode}</span>
            </div>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#f4f1ea]/10">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border border-[#f4f1ea]/12 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!parsedCode || submitting}
            className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {submitting ? 'Joining…' : 'Join club'}
          </button>
        </div>
      </form>
    </ClubModalShell>
  );
};

/* ══════════════════════════════════════════════════
   4. EditClubModal
══════════════════════════════════════════════════ */
export interface EditClubModalProps {
  club: ClubSummary;
  books: Book[];
  onUpdated: (club: ClubSummary) => void;
  onDeleted: () => void;
  onClose: () => void;
}

export const EditClubModal: React.FC<EditClubModalProps> = ({
  club,
  books,
  onUpdated,
  onDeleted,
  onClose
}) => {
  const [name, setName] = useState(club.name);
  const [accentColor, setAccentColor] = useState(club.accent_color || CLUB_ACCENT_SWATCHES[0].color);
  const [meetingAt, setMeetingAt] = useState(club.meeting_at || '');
  const [checkpointLabel, setCheckpointLabel] = useState(club.checkpoint_label || '');
  const [currentPick, setCurrentPick] = useState<ClubPick | null>(club.current_pick);
  const [pickDirty, setPickDirty] = useState(false);
  const [failedPickCover, setFailedPickCover] = useState<string | null>(null);

  const [inviteCode, setInviteCode] = useState(club.invite_code);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotatedClub, setRotatedClub] = useState<ClubSummary | null>(null);

  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busyRef = useRef(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  const busy = saving || deleting || rotating;
  const trimmedName = name.trim();

  const handleDismiss = () => {
    if (busyRef.current) return;
    if (rotatedClub) {
      onUpdated(rotatedClub);
    }
    onClose();
  };

  const handleCopyInvite = async () => {
    try {
      await navigator.clipboard.writeText(clubInviteUrl(inviteCode));
      setCopiedInvite(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedInvite(false), 2000);
    } catch {
      setError('Could not copy to clipboard.');
    }
  };

  const handleRotateInvite = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setRotating(true);
    setError(null);
    try {
      const updated = await api.updateClub(club.id, { rotate_invite: true });
      setInviteCode(updated.invite_code);
      setRotatedClub(updated);
    } catch (err) {
      setError(errorText(err, 'Could not rotate the invite code.'));
    } finally {
      busyRef.current = false;
      setRotating(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedName || busyRef.current) return;
    busyRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const payload: Parameters<typeof api.updateClub>[1] = {
        name: trimmedName,
        accent_color: accentColor,
        meeting_at: meetingAt.trim(),
        checkpoint_label: checkpointLabel.trim()
      };
      if (pickDirty) payload.current_pick = currentPick;
      const updated = await api.updateClub(club.id, payload);
      onUpdated(updated);
    } catch (err) {
      setError(errorText(err, 'Could not update club settings.'));
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (busyRef.current) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    busyRef.current = true;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteClub(club.id);
      onDeleted();
    } catch (err) {
      setError(errorText(err, 'Could not delete the club.'));
      setConfirmDelete(false);
    } finally {
      busyRef.current = false;
      setDeleting(false);
    }
  };

  const selectedBookId =
    currentPick?.book_id && books.some((b) => b.id === currentPick.book_id)
      ? currentPick.book_id
      : '';
  const pickOptions = useMemo<FolioSelectOption[]>(
    () =>
      books.map((b) => ({
        value: b.id,
        label: b.title,
        subtitle: b.author || undefined,
        dot: b.spine_color || undefined
      })),
    [books]
  );

  return (
    <ClubModalShell
      eyebrow="HOST SETTINGS"
      title="Edit club"
      maxWidthClass="sm:max-w-[520px]"
      busy={busy}
      onClose={handleDismiss}
    >
      <form onSubmit={handleSave} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="edit-club-name" className={labelClass}>
            Club name
          </label>
          <input
            id="edit-club-name"
            type="text"
            required
            maxLength={80}
            value={name}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
            className={fieldClass}
          />
        </div>

        <AccentSwatchPicker
          label="Club accent"
          value={accentColor}
          disabled={busy}
          onChange={setAccentColor}
        />

        {/* Current Pick */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label id="edit-club-pick-label" htmlFor="edit-club-pick" className={labelClass}>
              Current pick
            </label>
            {currentPick && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setCurrentPick(null);
                  setPickDirty(true);
                }}
                className="bg-transparent border-0 p-0 font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#8f887d] hover:text-[#e2729b] cursor-pointer transition-colors"
              >
                Clear pick
              </button>
            )}
          </div>
          {currentPick && (
            <div className="flex items-center gap-2.5 px-3 py-2 rounded-xl bg-[#12110f] border border-[#f4f1ea]/10">
              <div
                className="w-6 h-9 rounded-[2.5px] shrink-0 overflow-hidden border border-[#f4f1ea]/15"
                style={{
                  background: `linear-gradient(155deg, ${currentPick.spine_color || '#7d1d1c'}, ${currentPick.spine_dark || '#430d0c'})`
                }}
              >
                {currentPick.cover_url && failedPickCover !== currentPick.cover_url && (
                  <img
                    src={currentPick.cover_url}
                    alt=""
                    className="w-full h-full object-cover block"
                    referrerPolicy="no-referrer"
                    onError={() => setFailedPickCover(currentPick.cover_url)}
                  />
                )}
              </div>
              <div className="min-w-0">
                <div className="font-serif-editorial italic text-[14px] text-[#f4f1ea] truncate">
                  {currentPick.title}
                </div>
                {currentPick.author && (
                  <div className="text-[11.5px] text-[#8f887d] truncate">{currentPick.author}</div>
                )}
              </div>
            </div>
          )}
          <FolioSelect
            id="edit-club-pick"
            ariaLabelledBy="edit-club-pick-label"
            variant="default"
            value={selectedBookId}
            disabled={busy}
            placeholder={
              currentPick ? 'Switch pick from your shelves…' : 'Choose from your shelves…'
            }
            onChange={(id) => {
              if (!id) return;
              const match = books.find((b) => b.id === id);
              if (match) {
                setCurrentPick(bookToClubPick(match));
                setPickDirty(true);
              }
            }}
            options={pickOptions}
          />
        </div>

        {/* Schedule */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="edit-club-meeting" className={labelClass}>
              Next meeting
            </label>
            <input
              id="edit-club-meeting"
              type="text"
              maxLength={80}
              value={meetingAt}
              disabled={busy}
              onChange={(e) => setMeetingAt(e.target.value)}
              placeholder="Sun, May 10 · 6 PM"
              className={fieldClass}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="edit-club-checkpoint" className={labelClass}>
              Reading checkpoint
            </label>
            <input
              id="edit-club-checkpoint"
              type="text"
              maxLength={120}
              value={checkpointLabel}
              disabled={busy}
              onChange={(e) => setCheckpointLabel(e.target.value)}
              placeholder="Through Chapter 8"
              className={fieldClass}
            />
          </div>
        </div>

        {/* Invite Code */}
        <div className="flex flex-col gap-1.5 pt-2 border-t border-[#f4f1ea]/10">
          <span className={labelClass}>Invite code</span>
          <div className="flex items-center gap-2 flex-wrap">
            <code className="px-3 py-1.5 rounded-lg bg-[#12110f] border border-[#f4f1ea]/12 font-mono-editorial text-[12px] tracking-[0.12em] text-[#f4f1ea]">
              {inviteCode}
            </code>
            <button
              type="button"
              disabled={busy}
              onClick={handleCopyInvite}
              className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
            >
              {copiedInvite ? <Check size={12} className="text-[#7fa886]" /> : <Copy size={12} />}
              <span>{copiedInvite ? 'Copied link' : 'Copy link'}</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleRotateInvite}
              className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3 rounded-lg bg-transparent hover:bg-[#f4f1ea]/[0.06] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
            >
              <ArrowsClockwise size={12} />
              <span>{rotating ? 'Rotating…' : 'Rotate'}</span>
            </button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
          >
            {error}
          </div>
        )}

        {/* Footer + Danger Zone */}
        <div className="flex items-center justify-between gap-2 pt-3 border-t border-[#f4f1ea]/10 flex-wrap">
          <button
            type="button"
            disabled={busy}
            onClick={handleDelete}
            className={`touch-target inline-flex items-center gap-1.5 h-11 md:h-9 px-3 rounded-xl border text-[12px] cursor-pointer transition-colors disabled:opacity-50 ${
              confirmDelete
                ? 'bg-[#a8385f] border-[#e2729b] text-[#f4f1ea] font-medium'
                : 'bg-transparent border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#e2729b] hover:border-[#e2729b]/40'
            }`}
          >
            <Trash size={13} />
            <span>
              {deleting ? 'Deleting…' : confirmDelete ? 'Confirm delete club' : 'Delete club'}
            </span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handleDismiss}
              className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border border-[#f4f1ea]/12 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!trimmedName || busy}
              className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </div>
      </form>
    </ClubModalShell>
  );
};

/* ══════════════════════════════════════════════════
   5. NominateBookModal
══════════════════════════════════════════════════ */
export interface NominateBookModalProps {
  clubId: string;
  pollId: string;
  onNominated: (poll: ClubPoll) => void;
  onClose: () => void;
}

export const NominateBookModal: React.FC<NominateBookModalProps> = ({
  clubId,
  pollId,
  onNominated,
  onClose
}) => {
  const [mode, setMode] = useState<'dig' | 'manual'>('dig');
  // Dig search state
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchTicketRef = useRef(0);

  // Manual entry state
  const [manualTitle, setManualTitle] = useState('');
  const [manualAuthor, setManualAuthor] = useState('');
  const [manualSpine, setManualSpine] = useState<string>(CLOTHS[0].cloth[0]);

  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [failedResultCovers, setFailedResultCovers] = useState<ReadonlySet<string>>(() => new Set());
  const submittingRef = useRef(false);

  useEffect(
    () => () => {
      searchTicketRef.current += 1;
    },
    []
  );

  const busy = submittingId !== null;

  const handleDigSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    const ticket = ++searchTicketRef.current;
    setSearching(true);
    setHasSearched(true);
    setSearchError(null);
    setSubmitError(null);
    try {
      const data = await api.search(q, 'all');
      if (ticket !== searchTicketRef.current) return;
      setResults(data.results.slice(0, 18));
    } catch (err) {
      if (ticket !== searchTicketRef.current) return;
      setResults([]);
      setSearchError(errorText(err, 'Search did not complete.'));
    } finally {
      if (ticket === searchTicketRef.current) setSearching(false);
    }
  };

  const handleNominateResult = async (result: SearchResult) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmittingId(result.id);
    setSubmitError(null);
    try {
      const safeCoverUrl = result.coverUrl ? api.searchCoverSrc(result.coverUrl) : '';
      const poll = await api.addClubPollOption(clubId, pollId, {
        title: result.title,
        author: result.author,
        cover_url: safeCoverUrl,
        source_name: result.sourceName,
        download_url: result.downloadUrl,
        spine_color: result.spineColor || '#7d1d1c'
      });
      onNominated(poll);
    } catch (err) {
      setSubmitError(errorText(err, 'Could not add that nomination.'));
    } finally {
      submittingRef.current = false;
      setSubmittingId(null);
    }
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedTitle = manualTitle.trim();
    if (!trimmedTitle || submittingRef.current) return;
    submittingRef.current = true;
    setSubmittingId('manual');
    setSubmitError(null);
    try {
      const poll = await api.addClubPollOption(clubId, pollId, {
        title: trimmedTitle,
        author: manualAuthor.trim(),
        spine_color: manualSpine
      });
      onNominated(poll);
    } catch (err) {
      setSubmitError(errorText(err, 'Could not add that nomination.'));
    } finally {
      submittingRef.current = false;
      setSubmittingId(null);
    }
  };

  return (
    <ClubModalShell
      eyebrow="NEXT PICK POLL"
      title="Nominate a book"
      maxWidthClass="sm:max-w-[540px]"
      busy={busy}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {/* Mode Switcher */}
        <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#12110f] border border-[#f4f1ea]/10">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMode('dig');
              setSubmitError(null);
            }}
            className={`touch-target inline-flex items-center justify-center gap-1.5 h-11 md:h-8 rounded-lg border-0 font-mono-editorial text-[11px] cursor-pointer transition-colors ${
              mode === 'dig'
                ? 'bg-[#262421] text-[#f4f1ea] font-medium'
                : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
            }`}
          >
            <MagnifyingGlass size={13} className={mode === 'dig' ? 'text-[#e2729b]' : ''} />
            <span>Dig search</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMode('manual');
              setSubmitError(null);
            }}
            className={`touch-target inline-flex items-center justify-center gap-1.5 h-11 md:h-8 rounded-lg border-0 font-mono-editorial text-[11px] cursor-pointer transition-colors ${
              mode === 'manual'
                ? 'bg-[#262421] text-[#f4f1ea] font-medium'
                : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
            }`}
          >
            <PencilSimple size={13} className={mode === 'manual' ? 'text-[#e2729b]' : ''} />
            <span>Manual entry</span>
          </button>
        </div>

        {mode === 'dig' ? (
          <div className="flex flex-col gap-3">
            <form onSubmit={handleDigSearch} className="flex items-center gap-2">
              <input
                type="text"
                autoFocus
                maxLength={200}
                value={query}
                disabled={busy}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search title, author, or ISBN across directories…"
                aria-label="Search books to nominate"
                className={`${fieldClass} flex-1`}
              />
              <button
                type="submit"
                disabled={!query.trim() || searching || busy}
                className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-[#a8385f]/20 hover:bg-[#a8385f] border border-[#e2729b]/45 text-[#e99ab5] hover:text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45"
              >
                {searching ? 'Digging…' : 'Search'}
              </button>
            </form>

            {searchError && (
              <div
                role="alert"
                className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
              >
                {searchError}
              </div>
            )}

            <div className="max-h-[300px] overflow-y-auto flex flex-col gap-1.5 pr-0.5">
              {!hasSearched && !searching && (
                <div className="py-6 text-center font-serif-editorial italic text-[13.5px] text-[#8f887d]">
                  Search your connected directories to nominate a book with its cover and source link.
                </div>
              )}

              {hasSearched && !searching && results.length === 0 && !searchError && (
                <div className="py-6 text-center text-[12.5px] text-[#8f887d]">
                  No matching books found. Try another query or switch to Manual entry.
                </div>
              )}

              {results.map((item) => {
                const coverSrc = item.coverUrl ? api.searchCoverSrc(item.coverUrl) : '';
                const nominatingThis = submittingId === item.id;
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 p-2 rounded-xl bg-[#12110f] border border-[#f4f1ea]/10 hover:border-[#f4f1ea]/20 transition-colors"
                  >
                    <div
                      className="w-8 h-12 rounded-[3px] shrink-0 overflow-hidden border border-[#f4f1ea]/15"
                      style={{
                        background: `linear-gradient(155deg, ${item.spineColor || '#7d1d1c'}, ${item.spineDark || '#430d0c'})`
                      }}
                    >
                      {coverSrc && !failedResultCovers.has(coverSrc) && (
                        <img
                          src={coverSrc}
                          alt=""
                          loading="lazy"
                          className="w-full h-full object-cover block"
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setFailedResultCovers((prev) => new Set(prev).add(coverSrc))
                          }
                        />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="font-serif-editorial italic text-[14.5px] leading-snug text-[#f4f1ea] truncate">
                        {item.title}
                      </div>
                      <div className="text-[11.5px] text-[#c9c4ba] truncate">
                        {item.author || 'Unknown author'}
                      </div>
                      <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.06em] text-[#6f6a62] truncate mt-0.5">
                        {[item.sourceName, item.format, item.year].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleNominateResult(item)}
                      className="touch-target shrink-0 h-11 md:h-8 px-3 rounded-lg bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[11.5px] font-medium cursor-pointer transition-colors disabled:opacity-45"
                    >
                      {nominatingThis ? 'Adding…' : 'Nominate'}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <form onSubmit={handleManualSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="nominate-manual-title" className={labelClass}>
                Book title
              </label>
              <input
                id="nominate-manual-title"
                type="text"
                required
                autoFocus
                maxLength={300}
                value={manualTitle}
                disabled={busy}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="Title of the book…"
                className={fieldClass}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="nominate-manual-author" className={labelClass}>
                Author
              </label>
              <input
                id="nominate-manual-author"
                type="text"
                maxLength={200}
                value={manualAuthor}
                disabled={busy}
                onChange={(e) => setManualAuthor(e.target.value)}
                placeholder="Author name…"
                className={fieldClass}
              />
            </div>

            <div className="flex flex-col gap-2" role="radiogroup" aria-label="Spine cloth color">
              <span className={labelClass}>Spine cloth</span>
              <div className="flex items-center gap-0.5 md:gap-2 flex-wrap">
                {CLOTHS.map(({ name: clothName, cloth }) => {
                  const hex = cloth[0];
                  const selected = manualSpine.toLowerCase() === hex.toLowerCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={clothName}
                      title={clothName}
                      disabled={busy}
                      onClick={() => setManualSpine(hex)}
                      className="touch-target-sq w-11 h-11 md:w-7 md:h-7 grid place-items-center bg-transparent border-0 p-0 cursor-pointer rounded-full"
                    >
                      <span
                        className={`w-7 h-7 rounded-full grid place-items-center border-2 transition-transform ${
                          selected
                            ? 'border-[#f4f1ea] scale-110'
                            : 'border-transparent hover:scale-105 opacity-85 hover:opacity-100'
                        }`}
                        style={{ backgroundColor: hex }}
                      >
                        {selected && <Check size={12} weight="bold" className="text-[#f4f1ea]" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#f4f1ea]/10">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border border-[#f4f1ea]/12 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!manualTitle.trim() || busy}
                className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {submittingId === 'manual' ? 'Adding…' : 'Nominate book'}
              </button>
            </div>
          </form>
        )}

        {submitError && (
          <div
            role="alert"
            className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
          >
            {submitError}
          </div>
        )}
      </div>
    </ClubModalShell>
  );
};

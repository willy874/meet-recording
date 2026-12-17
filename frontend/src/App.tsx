import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import {
  AppBar, Toolbar, Typography, Container, Box, Stack, Card, CardContent,
  Button, IconButton, TextField, MenuItem, Select, FormControlLabel, Checkbox,
  Tabs, Tab, Chip, List, ListItem, ListItemButton, ListItemText, LinearProgress,
  Alert, Tooltip, InputLabel, FormControl, useColorScheme, Divider, Snackbar,
  ToggleButton, ToggleButtonGroup, Dialog, DialogTitle, DialogContent, DialogActions,
} from '@mui/material'
import AddIcon from '@mui/icons-material/Add'
import RefreshIcon from '@mui/icons-material/Refresh'
import PauseIcon from '@mui/icons-material/Pause'
import PlayArrowIcon from '@mui/icons-material/PlayArrow'
import StopIcon from '@mui/icons-material/Stop'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import DownloadIcon from '@mui/icons-material/Download'
import VideocamIcon from '@mui/icons-material/Videocam'
import FiberManualRecordIcon from '@mui/icons-material/FiberManualRecord'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlineOutlined'
import FolderOpenIcon from '@mui/icons-material/FolderOpen'
import StorageIcon from '@mui/icons-material/Storage'
import LightModeIcon from '@mui/icons-material/LightMode'
import DarkModeIcon from '@mui/icons-material/DarkMode'
import SettingsBrightnessIcon from '@mui/icons-material/SettingsBrightness'
import { useTheme } from '@mui/material/styles'
import { statusColor } from './theme'

type Segment = { start: number; end: number; text: string }
type Info = { language: string; language_probability: number; duration: number }
type Estimate = { duration_seconds: number; eta_seconds: number; model: string; device: string; compute: string }
type JobStatus = 'queued' | 'running' | 'paused' | 'done' | 'error' | 'cancelled'
type JobSummary = {
  id: string; filename: string; status: JobStatus; created_at: number;
  language: string | null; duration_seconds: number | null; segment_count: number;
  progress: number; error: string | null;
  live?: boolean; listen_url?: string | null;
  model?: string;
  // false: an OBS job that only records (no transcript).
  transcribe?: boolean;
  // Set on a job that transcribes another job's recording.
  source_job_id?: string | null;
}
type ModelInfo = {
  id: string; params: string; size: string; note: string;
  rtf: number; live_chunk: number; live_viable: boolean; cached: boolean;
  disk_bytes: number; downloading: boolean;
  downloaded_bytes: number; download_total_bytes: number;
  download_progress: number; download_error: string | null; in_use: boolean;
}

const formatTs = (s: number) => {
  const t = Math.round(s * 10) / 10
  const m = Math.floor(t / 60)
  const sec = (t - m * 60).toFixed(1).padStart(4, '0')
  return `${m.toString().padStart(2, '0')}:${sec}`
}

const formatBytes = (b: number) => {
  if (!b) return '0 MB'
  const mb = b / 1024 ** 2
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(0)} MB`
}

/** Ask the backend to pop this folder open in Finder/Explorer on the host machine. */
const revealFolder = async (path: string) => {
  const r = await fetch('/api/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`)
}

const formatDuration = (s: number) => {
  if (s < 60) return `${s.toFixed(0)}s`
  const m = Math.floor(s / 60)
  const sec = Math.round(s % 60)
  if (m < 60) return `${m}m ${sec}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

// Clock time, always with hours so a running timer doesn't change width.
const formatClock = (s: number) => {
  const t = Math.max(0, Math.floor(s))
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`
}

// Pausable stopwatch over backend event timestamps (unix seconds). `since` is
// set while running; finished stretches fold into `accum`.
type Stopwatch = { accum: number; since: number | null }
const STOPWATCH_ZERO: Stopwatch = { accum: 0, since: null }
const swStart = (w: Stopwatch, ts: number): Stopwatch => (w.since === null ? { ...w, since: ts } : w)
const swStop = (w: Stopwatch, ts: number): Stopwatch =>
  w.since === null ? w : { accum: w.accum + Math.max(0, ts - w.since), since: null }
const swRead = (w: Stopwatch, now: number) => w.accum + (w.since === null ? 0 : Math.max(0, now - w.since))
const TERMINAL_STATUSES = ['done', 'error', 'cancelled']

export default function App() {
  const [jobs, setJobs] = useState<JobSummary[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [outputsDir, setOutputsDir] = useState<string | null>(null)
  // While a live job is being stopped, the backend is blocking until ffmpeg
  // releases the listen port. Any new job started during that window would
  // hit "Address already in use" and crash — so we lock navigation and show
  // a snackbar until the cancel call resolves.
  const [cancelPending, setCancelPending] = useState(false)
  const [navBlockedToast, setNavBlockedToast] = useState(false)
  const initialSelectDone = useRef(false)

  const guardedSelect = (id: string | null) => {
    if (cancelPending) {
      setNavBlockedToast(true)
      return
    }
    setSelected(id)
  }

  // Last poll's raw body. The list is polled every 2 s but rarely changes;
  // handing React an identical-but-new array would re-render the sidebar
  // (and, before JobDetail was memoized, the whole transcript) for nothing.
  const lastJobsBody = useRef('')

  // Stable identity: JobDetail is memoized and receives this as a prop.
  const refreshJobs = useCallback(async () => {
    try {
      const r = await fetch('/api/jobs')
      const body = await r.text()
      if (body !== lastJobsBody.current) {
        lastJobsBody.current = body
        const data = JSON.parse(body)
        setJobs(data.jobs)
        if (!initialSelectDone.current && data.jobs.length > 0) {
          setSelected(data.jobs[0].id)
        }
      }
      initialSelectDone.current = true
    } catch { /* ignore */ }
  }, [])

  // Jump to another job from inside JobDetail (e.g. the transcription it just
  // started). Stable identity, since JobDetail is memoized.
  const openJob = useCallback((id: string) => {
    refreshJobs()
    setSelected(id)
  }, [refreshJobs])

  const handleMissing = useCallback(
    () => setSelected((cur) => (cur === selected ? null : cur)),
    [selected],
  )

  const refreshOutputsDir = async () => {
    try {
      const r = await fetch('/api/outputs-dir')
      const data = await r.json()
      setOutputsDir(data.outputs_dir ?? null)
    } catch { /* ignore */ }
  }

  useEffect(() => {
    refreshJobs()
    refreshOutputsDir()
    const t = setInterval(refreshJobs, 2000)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'background.default' }}>
      <AppBar
        position="sticky"
        elevation={0}
        color="transparent"
        sx={{ backdropFilter: 'blur(12px)', borderBottom: 1, borderColor: 'divider' }}
      >
        <Toolbar>
          <Typography variant="h5" sx={{ flex: 1, fontWeight: 500 }}>
            Meet · 逐字稿
          </Typography>
          <ColorSchemeToggle />
        </Toolbar>
      </AppBar>

      <Container maxWidth="lg" sx={{ pt: 2 }}>
        <OutputsDirBar value={outputsDir} onChange={setOutputsDir} />
      </Container>

      <Container maxWidth="lg" sx={{ py: 4 }}>
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', md: '300px 1fr' },
            gap: 3,
            alignItems: 'start',
          }}
        >
          <Sidebar
            jobs={jobs}
            selected={selected}
            onSelect={guardedSelect}
            onRefresh={refreshJobs}
            onDeleted={(id) => {
              setJobs((prev) => prev.filter((j) => j.id !== id))
              // Force the next poll to apply even if it matches the pre-delete body.
              lastJobsBody.current = ''
              if (selected === id) setSelected(null)
            }}
          />
          <Box>
            {selected
              ? <JobDetail
                  key={selected}
                  jobId={selected}
                  onChange={refreshJobs}
                  onOpenJob={openJob}
                  // Deleted from another tab or the CLI, or the backend restarted.
                  onMissing={handleMissing}
                  onCancelPendingChange={setCancelPending}
                />
              : <NewJob
                  defaultOutputsDir={outputsDir}
                  onCreated={(id, autoSelect = true) => {
                    refreshJobs()
                    if (autoSelect) setSelected(id)
                  }} />}
          </Box>
        </Box>
      </Container>

      <Snackbar
        open={navBlockedToast}
        autoHideDuration={4000}
        onClose={() => setNavBlockedToast(false)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity="warning" variant="filled" onClose={() => setNavBlockedToast(false)}>
          正在停止前一個任務、釋放監聽埠中，請稍候再切換或建立新任務。
        </Alert>
      </Snackbar>
    </Box>
  )
}

function OutputsDirBar({ value, onChange }: { value: string | null; onChange: (v: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [opening, setOpening] = useState(false)

  const openFolder = async () => {
    if (!value) return
    setError(null)
    setOpening(true)
    try {
      await revealFolder(value)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setOpening(false)
    }
  }

  const startEdit = () => { setDraft(value ?? ''); setError(null); setEditing(true) }
  const cancel = () => { setEditing(false); setError(null) }

  const pickFolder = async () => {
    setError(null)
    setPicking(true)
    try {
      const r = await fetch('/api/outputs-dir/pick', { method: 'POST' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`)
      const path = (data?.path as string) || ''
      if (!path) return // cancelled
      if (!editing) setEditing(true)
      setDraft(path)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setPicking(false)
    }
  }

  const save = async () => {
    const path = draft.trim()
    if (!path) return
    setSaving(true); setError(null)
    try {
      const r = await fetch('/api/outputs-dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`)
      onChange(data.outputs_dir as string)
      setEditing(false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card variant="outlined" sx={{ mb: 0 }}>
      <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ alignItems: { sm: 'center' } }}>
          <Tooltip title="新任務沒有指定輸出資料夾時的預設位置；每個任務可自行覆寫">
            <Typography variant="body2" color="text.secondary" sx={{ flexShrink: 0 }}>
              預設輸出資料夾
            </Typography>
          </Tooltip>
          {editing ? (
            <>
              <TextField
                size="small"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="/絕對路徑/到/輸出資料夾"
                fullWidth
                disabled={saving}
                slotProps={{ input: { sx: { fontFamily: 'ui-monospace, monospace', fontSize: 13 } } }}
                onKeyDown={(e) => { if (e.key === 'Enter') save() }}
              />
              <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', flexShrink: 0 }}>
                <Tooltip title="開啟本機原生資料夾選擇對話框">
                  <span>
                    <Button size="small" onClick={pickFolder} disabled={saving || picking}>
                      {picking ? '選擇中…' : '選擇…'}
                    </Button>
                  </span>
                </Tooltip>
                <Button size="small" variant="contained" onClick={save} disabled={saving || !draft.trim()}>儲存</Button>
                <Button size="small" onClick={cancel} disabled={saving}>取消</Button>
              </Stack>
            </>
          ) : (
            <>
              <Tooltip title={value ? '點擊在檔案總管／Finder 開啟這個資料夾' : ''}>
                <Typography
                  component="button"
                  type="button"
                  variant="body2"
                  onClick={openFolder}
                  disabled={!value || opening}
                  sx={{
                    flex: 1,
                    textAlign: 'left',
                    fontFamily: 'ui-monospace, monospace',
                    fontSize: 13,
                    wordBreak: 'break-all',
                    border: 0,
                    p: 0,
                    bgcolor: 'transparent',
                    color: 'primary.main',
                    cursor: value ? 'pointer' : 'default',
                    textDecoration: 'underline',
                    textDecorationStyle: 'dotted',
                    textUnderlineOffset: 3,
                    '&:hover': { textDecorationStyle: 'solid' },
                    '&:disabled': { color: 'text.secondary', textDecoration: 'none' },
                  }}
                >
                  {value || '（載入中…）'}
                </Typography>
              </Tooltip>
              <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', flexShrink: 0 }}>
                <Tooltip title="在檔案總管／Finder 開啟">
                  <span>
                    <Button
                      size="small"
                      startIcon={<FolderOpenIcon />}
                      onClick={openFolder}
                      disabled={!value || opening}
                    >
                      開啟
                    </Button>
                  </span>
                </Tooltip>
                <Tooltip title="開啟本機原生資料夾選擇對話框">
                  <span>
                    <Button size="small" onClick={pickFolder} disabled={!value || picking}>
                      {picking ? '選擇中…' : '選擇…'}
                    </Button>
                  </span>
                </Tooltip>
                <Button size="small" onClick={startEdit} disabled={!value}>變更</Button>
              </Stack>
            </>
          )}
        </Stack>
        {error && <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert>}
      </CardContent>
    </Card>
  )
}

function ColorSchemeToggle() {
  const { mode, setMode } = useColorScheme()
  if (!mode) return null
  const next = mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light'
  const Icon = mode === 'light' ? LightModeIcon : mode === 'dark' ? DarkModeIcon : SettingsBrightnessIcon
  return (
    <Tooltip title={`配色：${mode}（點擊切換）`}>
      <IconButton onClick={() => setMode(next)}><Icon /></IconButton>
    </Tooltip>
  )
}

function Sidebar({ jobs, selected, onSelect, onRefresh, onDeleted }: {
  jobs: JobSummary[]; selected: string | null;
  onSelect: (id: string | null) => void; onRefresh: () => void;
  onDeleted: (id: string) => void;
}) {
  const [deleting, setDeleting] = useState<string | null>(null)
  const isTerminal = (s: JobStatus) => s === 'done' || s === 'error' || s === 'cancelled'

  const handleDelete = async (id: string) => {
    setDeleting(id)
    try {
      const r = await fetch(`/api/jobs/${id}`, { method: 'DELETE' })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      onDeleted(id)
    } catch { /* keep UI; next refresh will reconcile */ }
    finally { setDeleting(null) }
  }

  return (
    <Card sx={{ position: { md: 'sticky' }, top: { md: 88 } }}>
      <CardContent>
        <Stack direction="row" spacing={1} sx={{ mb: 1.5 }}>
          <Button
            startIcon={<AddIcon />}
            variant="contained"
            sx={{ flex: 1 }}
            onClick={() => onSelect(null)}
          >
            新任務
          </Button>
          <Tooltip title="重新整理">
            <IconButton onClick={onRefresh}><RefreshIcon /></IconButton>
          </Tooltip>
        </Stack>
        <Divider sx={{ mb: 1 }} />
        <List dense disablePadding sx={{ maxHeight: '70vh', overflowY: 'auto' }}>
          {jobs.length === 0 && (
            <Typography variant="body2" color="text.secondary" sx={{ textAlign: 'center', py: 4 }}>
              尚無任務
            </Typography>
          )}
          {jobs.map((j) => (
            <ListItem
              key={j.id}
              disablePadding
              sx={{ mb: 0.5 }}
              secondaryAction={isTerminal(j.status) ? (
                <Tooltip title="從清單移除">
                  <span>
                    <IconButton
                      edge="end"
                      size="small"
                      disabled={deleting === j.id}
                      onClick={(e) => { e.stopPropagation(); handleDelete(j.id) }}
                    >
                      <DeleteOutlineIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
              ) : null}
            >
              <ListItemButton
                selected={j.id === selected}
                onClick={() => onSelect(j.id)}
                sx={{ alignItems: 'flex-start', py: 1, px: 1.5 }}
              >
                <FiberManualRecordIcon
                  color={statusColor(j.status) as 'primary' | 'success' | 'error' | 'warning' | 'inherit'}
                  sx={{ fontSize: 10, mt: '8px', mr: 1 }}
                />
                <ListItemText
                  primary={j.filename}
                  secondary={
                    <Box component="span" sx={{ display: 'flex', gap: 0.75, fontSize: 11 }}>
                      <span>{j.status}</span>
                      <span>·</span>
                      {j.transcribe === false ? (
                        <span>🎬 只錄影</span>
                      ) : (
                        <>
                          <span>{(j.progress * 100).toFixed(0)}%</span>
                          <span>·</span>
                          <span>{j.segment_count} 段</span>
                        </>
                      )}
                    </Box>
                  }
                  slotProps={{
                    primary: { noWrap: true, variant: 'body2', sx: { fontWeight: 500 } },
                    secondary: { component: 'span' },
                  }}
                />
              </ListItemButton>
            </ListItem>
          ))}
        </List>
      </CardContent>
    </Card>
  )
}

const NEWJOB_PREFS_KEY = 'meet.newjob.prefs.v1'
// Bumped whenever a *default* changes in a way stored prefs should adopt.
// Prefs saved under an older rev get the changed fields reset (see
// loadNewJobPrefs) — otherwise every returning browser keeps the old default
// forever, since prefs are re-saved on each job.
const NEWJOB_PREFS_REV = 3
// Live chunk size. 15s is at or above the recommended minimum of `small` (the
// live default) and `medium`, so the default combo keeps up out of the box.
const DEFAULT_CHUNK_SECONDS = 15
type NewJobPrefs = {
  mode: 'file' | 'live'
  language: string
  model: string
  liveModel: string
  vad: boolean
  listenUrl: string
  chunkSeconds: number
  label: string
  // OBS tab: false = record only, no live transcript.
  liveTranscribe: boolean
  record: boolean
  recordKind: 'audio' | 'video'
  recordAudioFormat: 'm4a' | 'mp3' | 'wav'
  recordVideoFormat: 'mkv' | 'mp4' | 'ts'
  outputDir: string
  rev?: number
}
const NEWJOB_DEFAULTS: NewJobPrefs = {
  mode: 'file',
  language: 'auto',
  // Empty = "whatever the backend reports as default"; filled in once
  // /api/models resolves, so we never hard-code a model the backend may
  // have overridden via WHISPER_MODEL. File and live keep separate choices
  // (and separate backend defaults): large models can't keep up with a stream.
  model: '',
  liveModel: '',
  vad: true,
  listenUrl: 'tcp://0.0.0.0:9999?listen=1',
  chunkSeconds: DEFAULT_CHUNK_SECONDS,
  label: '',
  liveTranscribe: true,
  record: false,
  recordKind: 'audio',
  recordAudioFormat: 'm4a',
  recordVideoFormat: 'mkv',
  outputDir: '',
  rev: NEWJOB_PREFS_REV,
}
const loadNewJobPrefs = (): NewJobPrefs => {
  try {
    const raw = localStorage.getItem(NEWJOB_PREFS_KEY)
    if (!raw) return NEWJOB_DEFAULTS
    const stored = JSON.parse(raw) as Partial<NewJobPrefs>
    // rev 1 → 2 raised the default chunk size; adopt it instead of carrying
    // the stale 6s forward. Everything else the user set is kept.
    if ((stored.rev ?? 1) < 2) delete stored.chunkSeconds
    // rev 2 → 3 split the model into file (large-v3) / live (small) defaults;
    // drop the old shared pick so both adopt the new backend defaults.
    if ((stored.rev ?? 1) < 3) delete stored.model
    return { ...NEWJOB_DEFAULTS, ...stored, rev: NEWJOB_PREFS_REV }
  } catch {
    return NEWJOB_DEFAULTS
  }
}

function ModelManager({ open, onClose, models, defaultModel, liveDefaultModel, onChanged }: {
  open: boolean
  onClose: () => void
  models: ModelInfo[]
  defaultModel: string
  liveDefaultModel: string
  onChanged: () => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const call = async (path: string, method: 'POST' | 'DELETE') => {
    setBusy(path)
    setError(null)
    try {
      const r = await fetch(path, { method })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`)
      onChanged()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const totalOnDisk = models.reduce((sum, m) => sum + (m.cached ? m.disk_bytes : 0), 0)

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>模型管理</DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          權重存在 Hugging Face 快取；下載後即可離線使用。目前共佔用 {formatBytes(totalOnDisk)}。
        </Typography>
        {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>{error}</Alert>}
        <Stack spacing={1.5}>
          {models.map((m) => (
            <Card key={m.id} variant="outlined">
              <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ alignItems: { sm: 'center' } }}>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                      <Typography sx={{ fontWeight: 500 }}>{m.id}</Typography>
                      {m.id === defaultModel && <Chip size="small" label="轉檔預設" />}
                      {m.id === liveDefaultModel && <Chip size="small" label="直播預設" />}
                      {m.cached
                        ? <Chip size="small" color="success" label={`已下載 · ${formatBytes(m.disk_bytes)}`} />
                        : <Chip
                            size="small"
                            variant="outlined"
                            // A cancelled download leaves resumable leftovers —
                            // say so, since 卸載 can clear them.
                            label={m.disk_bytes && !m.downloading
                              ? `未下載 · 約 ${m.size}（殘留 ${formatBytes(m.disk_bytes)}）`
                              : `未下載 · 約 ${m.size}`}
                          />}
                      {m.in_use && <Chip size="small" color="warning" label="使用中" />}
                      {!m.live_viable && <Chip size="small" variant="outlined" label="不適合直播" />}
                    </Stack>
                    <Typography variant="caption" color="text.secondary">
                      {m.params} · {m.note} · 直播建議 chunk ≥ {m.live_chunk}s
                    </Typography>
                    {m.downloading && (
                      <Box sx={{ mt: 1 }}>
                        <LinearProgress
                          variant={m.download_total_bytes ? 'determinate' : 'indeterminate'}
                          value={m.download_progress * 100}
                          sx={{ height: 6, borderRadius: 3 }}
                        />
                        <Typography variant="caption" color="text.secondary">
                          下載中 {(m.download_progress * 100).toFixed(0)}%
                          {m.download_total_bytes
                            ? ` · ${formatBytes(m.downloaded_bytes)} / ${formatBytes(m.download_total_bytes)}`
                            : ''}
                        </Typography>
                      </Box>
                    )}
                    {m.download_error && !m.downloading && (
                      <Typography variant="caption" color="error">下載失敗：{m.download_error}</Typography>
                    )}
                  </Box>
                  <Stack direction="row" spacing={1} sx={{ flexShrink: 0 }}>
                    {m.downloading ? (
                      <Button
                        size="small"
                        color="error"
                        startIcon={<StopIcon />}
                        onClick={() => call(`/api/models/${m.id}/download/cancel`, 'POST')}
                        disabled={busy !== null}
                      >
                        取消
                      </Button>
                    ) : (
                      <Button
                        size="small"
                        variant={m.cached ? 'text' : 'contained'}
                        startIcon={<DownloadIcon />}
                        onClick={() => call(`/api/models/${m.id}/download`, 'POST')}
                        disabled={busy !== null || m.cached}
                      >
                        {m.cached ? '已下載' : '下載'}
                      </Button>
                    )}
                    <Tooltip title={m.in_use ? '有任務正在使用這個模型' : '刪除本機權重，之後要用需重新下載'}>
                      <span>
                        <Button
                          size="small"
                          color="error"
                          startIcon={<DeleteOutlineIcon />}
                          onClick={() => setConfirmDelete(m.id)}
                          // Enabled for leftovers too, so an aborted download
                          // can be cleaned up rather than lingering forever.
                          disabled={busy !== null || (!m.cached && !m.disk_bytes) || m.downloading || m.in_use}
                        >
                          卸載
                        </Button>
                      </span>
                    </Tooltip>
                  </Stack>
                </Stack>
              </CardContent>
            </Card>
          ))}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>關閉</Button>
      </DialogActions>

      <Dialog open={confirmDelete !== null} onClose={() => setConfirmDelete(null)}>
        <DialogTitle>卸載 {confirmDelete}？</DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            會刪除本機的權重檔（釋出 {formatBytes(models.find((m) => m.id === confirmDelete)?.disk_bytes ?? 0)}）。
            之後任何任務選到這個模型，都會先重新下載一次才能開始轉錄。
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmDelete(null)}>取消</Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => {
              const target = confirmDelete
              setConfirmDelete(null)
              if (target) call(`/api/models/${target}`, 'DELETE')
            }}
          >
            確認卸載
          </Button>
        </DialogActions>
      </Dialog>
    </Dialog>
  )
}

function NewJob({ onCreated, defaultOutputsDir }: {
  onCreated: (id: string, autoSelect?: boolean) => void
  defaultOutputsDir: string | null
}) {
  const [initial] = useState(loadNewJobPrefs)
  const [mode, setMode] = useState<'file' | 'live'>(initial.mode)
  const [files, setFiles] = useState<File[]>([])
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null)
  const [language, setLanguage] = useState(initial.language)
  const [fileModel, setFileModel] = useState(initial.model)
  const [liveModel, setLiveModel] = useState(initial.liveModel)
  const model = mode === 'live' ? liveModel : fileModel
  const setModel = mode === 'live' ? setLiveModel : setFileModel
  const [models, setModels] = useState<ModelInfo[]>([])
  const [backendDefaultModel, setBackendDefaultModel] = useState('')
  const [backendLiveDefaultModel, setBackendLiveDefaultModel] = useState('')
  const [vad, setVad] = useState(initial.vad)
  const [listenUrl, setListenUrl] = useState(initial.listenUrl)
  const [chunkSeconds, setChunkSeconds] = useState(initial.chunkSeconds)
  const [label, setLabel] = useState(initial.label)
  const [liveTranscribe, setLiveTranscribe] = useState(initial.liveTranscribe)
  const [record, setRecord] = useState(initial.record)
  const [recordKind, setRecordKind] = useState<'audio' | 'video'>(initial.recordKind)
  const [recordAudioFormat, setRecordAudioFormat] = useState<'m4a' | 'mp3' | 'wav'>(initial.recordAudioFormat)
  const [recordVideoFormat, setRecordVideoFormat] = useState<'mkv' | 'mp4' | 'ts'>(initial.recordVideoFormat)
  const [outputDir, setOutputDir] = useState(initial.outputDir)
  const [pickingOutputDir, setPickingOutputDir] = useState(false)
  const [openingOutputDir, setOpeningOutputDir] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Model catalog is backend-owned (it knows which weights are on disk and
  // what the configured default is), so fetch rather than hard-code it.
  const refreshModels = async (signal?: AbortSignal) => {
    try {
      const r = await fetch('/api/models', { signal })
      if (!r.ok) return
      const data = await r.json()
      const list: ModelInfo[] = data.models ?? []
      setModels(list)
      const fileDefault = (data.default as string) || ''
      const liveDefault = (data.live_default as string) || fileDefault
      setBackendDefaultModel(fileDefault)
      setBackendLiveDefaultModel(liveDefault)
      // Keep the user's stored choice unless the backend no longer offers it
      // (the job would be rejected as "unknown model").
      const known = (id: string) => list.some((m) => m.id === id)
      setFileModel((cur) => (cur && known(cur) ? cur : fileDefault))
      setLiveModel((cur) => (cur && known(cur) ? cur : liveDefault))
    } catch { /* offline backend — the Select just stays empty */ }
  }

  useEffect(() => {
    const ctrl = new AbortController()
    refreshModels(ctrl.signal)
    return () => ctrl.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Poll only while it matters: the manager is open, or a download is running
  // in the background (so the Select's "未下載" hints settle on their own).
  const anyDownloading = models.some((m) => m.downloading)
  useEffect(() => {
    if (!manageOpen && !anyDownloading) return
    const ctrl = new AbortController()
    const t = setInterval(() => refreshModels(ctrl.signal), 1500)
    return () => { ctrl.abort(); clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manageOpen, anyDownloading])

  const downloadModel = async (id: string) => {
    setError(null)
    try {
      const r = await fetch(`/api/models/${id}/download`, { method: 'POST' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`)
      refreshModels()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const pickOutputDir = async () => {
    setPickingOutputDir(true)
    try {
      const r = await fetch('/api/outputs-dir/pick', { method: 'POST' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`)
      const path = (data?.path as string) || ''
      if (path) setOutputDir(path)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setPickingOutputDir(false)
    }
  }

  // Blank field means "use the global default", so that's what we open.
  const openOutputDir = async () => {
    const target = outputDir.trim() || defaultOutputsDir
    if (!target) return
    setError(null)
    setOpeningOutputDir(true)
    try {
      await revealFolder(target)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setOpeningOutputDir(false)
    }
  }

  // When entering live mode, ask the backend for a listen URL whose port
  // isn't already used by another active live job — that's what makes
  // running multiple OBS streams (one per port) work without collision.
  useEffect(() => {
    if (mode !== 'live') return
    const ctrl = new AbortController()
    ;(async () => {
      try {
        const r = await fetch(`/api/live/suggest?base=${encodeURIComponent(listenUrl)}`, { signal: ctrl.signal })
        if (!r.ok) return
        const data = await r.json()
        const suggested = data.listen_url as string | undefined
        if (suggested && suggested !== listenUrl) {
          setListenUrl(suggested)
        }
      } catch { /* ignore — keep whatever the user already has */ }
    })()
    return () => ctrl.abort()
    // Only re-run when switching tabs; we don't want to fight the user
    // while they're typing into the field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  const persistPrefs = () => {
    const prefs: NewJobPrefs = {
      mode, language, model: fileModel, liveModel, vad, listenUrl, chunkSeconds, label,
      liveTranscribe, record, recordKind, recordAudioFormat, recordVideoFormat,
      outputDir, rev: NEWJOB_PREFS_REV,
    }
    try { localStorage.setItem(NEWJOB_PREFS_KEY, JSON.stringify(prefs)) } catch { /* ignore quota */ }
  }

  // An OBS job that only records loads no model, so every transcription
  // setting (model, language, VAD, chunk size) is hidden and not sent.
  const recordOnly = mode === 'live' && !liveTranscribe
  // Record-only always records — that's the whole job.
  const willRecord = record || recordOnly
  const selectedModel = recordOnly ? null : models.find((m) => m.id === model) ?? null
  // A chunk must finish transcribing before the next one arrives. Models
  // slower than real time can't win that race at any chunk size, so they get
  // a hard warning; the rest just need a chunk long enough to amortize their
  // per-chunk cost, which we offer to apply in one click.
  const liveTooSlow = mode === 'live' && selectedModel !== null && !selectedModel.live_viable
  const chunkTooShort = mode === 'live' && selectedModel !== null
    && selectedModel.live_viable && chunkSeconds < selectedModel.live_chunk
  const fasterLiveModel = models.find((m) => m.live_viable && m.cached)?.id ?? (backendLiveDefaultModel || 'small')

  const handleStartFile = async () => {
    if (files.length === 0 || submitting) return
    persistPrefs()
    setSubmitting(true); setError(null)
    setBatchProgress({ done: 0, total: files.length })
    const errors: string[] = []
    let lastId: string | null = null
    for (let i = 0; i < files.length; i++) {
      const f = files[i]
      const form = new FormData()
      form.append('file', f)
      if (language) form.append('language', language)
      if (model) form.append('model', model)
      form.append('vad', vad ? 'true' : 'false')
      if (outputDir.trim()) form.append('output_dir', outputDir.trim())
      try {
        const r = await fetch('/api/jobs', { method: 'POST', body: form })
        const data = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : `HTTP ${r.status}`)
        lastId = data.id
        // refresh sidebar after every job; do NOT auto-select so user stays on the form
        onCreated(data.id, false)
      } catch (e) {
        errors.push(`${f.name}: ${(e as Error).message}`)
      }
      setBatchProgress({ done: i + 1, total: files.length })
    }
    if (errors.length) setError(errors.join('\n'))
    setBatchProgress(null)
    setSubmitting(false)
    if (errors.length === 0) {
      setFiles([])
      // single file: keep legacy behavior of jumping to detail
      if (files.length === 1 && lastId) onCreated(lastId, true)
    }
  }

  const handleStartLive = async () => {
    if (!listenUrl || submitting) return
    persistPrefs()
    setSubmitting(true); setError(null)
    const form = new FormData()
    form.append('listen_url', listenUrl)
    form.append('transcribe', recordOnly ? 'false' : 'true')
    if (!recordOnly) {
      if (language) form.append('language', language)
      if (model) form.append('model', model)
      form.append('vad', vad ? 'true' : 'false')
      form.append('chunk_seconds', String(chunkSeconds))
    }
    if (label) form.append('label', label)
    form.append('record', willRecord ? 'true' : 'false')
    if (willRecord) {
      form.append('record_kind', recordKind)
      form.append('record_format', recordKind === 'audio' ? recordAudioFormat : recordVideoFormat)
    }
    if (outputDir.trim()) form.append('output_dir', outputDir.trim())
    try {
      const r = await fetch('/api/live', { method: 'POST', body: form })
      if (!r.ok) {
        const payload = await r.json().catch(() => null)
        const detail = payload?.detail
        if (r.status === 409 && detail && typeof detail === 'object') {
          const suggested = detail.suggested_listen_url as string | undefined
          if (suggested) setListenUrl(suggested)
          throw new Error(
            `${detail.message || '監聽埠衝突'}` +
            (suggested ? `\n已自動建議改用：${suggested}（再按一次開始監聽）` : ''),
          )
        }
        throw new Error(typeof detail === 'string' ? detail : `HTTP ${r.status}`)
      }
      const data = await r.json()
      onCreated(data.id)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Card>
      <CardContent>
        <Typography variant="h5" sx={{ mb: 2 }}>新任務</Typography>

        <Tabs
          value={mode}
          onChange={(_, v) => setMode(v)}
          sx={{ mb: 3, '& .MuiTabs-indicator': { height: 3, borderRadius: 3 } }}
        >
          <Tab value="file" label="檔案上傳" />
          <Tab value="live" label="OBS 錄製" />
        </Tabs>

        {mode === 'file' ? (
          <Box sx={{ mb: 2 }}>
            <Stack direction="row" spacing={1} useFlexGap sx={{ mb: files.length ? 1 : 0, alignItems: 'center', flexWrap: 'wrap' }}>
              <Button variant="outlined" component="label">
                {files.length === 0
                  ? '選擇音訊／影片檔（可多選）'
                  : `已選 ${files.length} 個檔案（再點可累加）`}
                <input
                  hidden
                  type="file"
                  accept="audio/*,video/*"
                  multiple
                  onChange={(e) => {
                    const picked = Array.from(e.target.files ?? [])
                    if (picked.length === 0) return
                    setFiles((prev) => {
                      const seen = new Set(prev.map((f) => `${f.name}|${f.size}|${f.lastModified}`))
                      const merged = [...prev]
                      for (const f of picked) {
                        const key = `${f.name}|${f.size}|${f.lastModified}`
                        if (!seen.has(key)) { merged.push(f); seen.add(key) }
                      }
                      return merged
                    })
                    // allow re-picking the same file later
                    e.target.value = ''
                  }}
                />
              </Button>
              {files.length > 0 && (
                <Button size="small" onClick={() => setFiles([])} disabled={submitting}>清空</Button>
              )}
            </Stack>
            {files.length > 0 && (
              <List dense disablePadding sx={{ maxHeight: 200, overflowY: 'auto', border: 1, borderColor: 'divider', borderRadius: 1 }}>
                {files.map((f, i) => (
                  <ListItem
                    key={`${f.name}-${f.size}-${f.lastModified}-${i}`}
                    secondaryAction={
                      <Button
                        size="small"
                        onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                        disabled={submitting}
                      >
                        移除
                      </Button>
                    }
                  >
                    <ListItemText
                      primary={f.name}
                      secondary={`${(f.size / (1024 * 1024)).toFixed(1)} MB`}
                      slotProps={{ primary: { noWrap: true, variant: 'body2' } }}
                    />
                  </ListItem>
                ))}
              </List>
            )}
            {batchProgress && (
              <Box sx={{ mt: 1 }}>
                <Typography variant="caption" color="text.secondary">
                  建立任務中… {batchProgress.done}/{batchProgress.total}
                </Typography>
                <LinearProgress
                  variant="determinate"
                  value={(batchProgress.done / Math.max(1, batchProgress.total)) * 100}
                  sx={{ mt: 0.5, height: 4, borderRadius: 2 }}
                />
              </Box>
            )}
          </Box>
        ) : (
          <Stack spacing={2} sx={{ mb: 2 }}>
            <Box>
              <ToggleButtonGroup
                size="small"
                exclusive
                color="primary"
                value={liveTranscribe ? 'transcribe' : 'record'}
                onChange={(_, v) => {
                  if (!v) return
                  const next = v === 'transcribe'
                  setLiveTranscribe(next)
                  // "Only record" is almost always about keeping the video.
                  if (!next) setRecordKind('video')
                }}
              >
                <ToggleButton value="transcribe">錄製＋即時逐字稿</ToggleButton>
                <ToggleButton value="record">只錄影（不轉逐字稿）</ToggleButton>
              </ToggleButtonGroup>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
                {liveTranscribe
                  ? '邊收 OBS 串流邊用 Whisper 轉字幕；可勾選同步保留原始檔。'
                  : '只把 OBS 串流存成檔案，不載入模型、不吃 CPU。錄完可在任務頁選模型（例如較準的 large-v3）轉成逐字稿。'}
              </Typography>
            </Box>
            <TextField
              label="監聽 URL"
              value={listenUrl}
              onChange={(e) => setListenUrl(e.target.value)}
              fullWidth
              slotProps={{ input: { sx: { fontFamily: 'ui-monospace, monospace' } } }}
            />
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                label="標籤（可選）"
                placeholder="OBS Live"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                sx={{ flex: 1 }}
              />
              {!recordOnly && (
                <TextField
                  label="chunk 秒數"
                  type="number"
                  value={chunkSeconds}
                  onChange={(e) => setChunkSeconds(Number(e.target.value) || DEFAULT_CHUNK_SECONDS)}
                  slotProps={{ htmlInput: { min: 2, max: 60 } }}
                  sx={{ width: 140 }}
                />
              )}
            </Stack>
            {liveTooSlow && selectedModel && (
              <Alert
                severity="error"
                variant="outlined"
                action={
                  <Button size="small" color="inherit" onClick={() => setModel(fasterLiveModel)}>
                    改用 {fasterLiveModel}
                  </Button>
                }
              >
                <Typography variant="body2">
                  <strong>{selectedModel.id}</strong> 在 CPU 上約需 {selectedModel.rtf}× 實時
                  （轉 1 秒音訊要花 {selectedModel.rtf} 秒），比串流進來的速度還慢——
                  <strong>不論 chunk 秒數設多少都會愈落後愈多</strong>（來不及轉的音訊會先在記憶體排隊，
                  超過上限就會丟掉最舊的那段）。
                  直播請用 <strong>{fasterLiveModel}</strong>；{selectedModel.id} 留給事後轉檔案。
                </Typography>
              </Alert>
            )}
            {chunkTooShort && selectedModel && (
              <Alert
                severity="warning"
                variant="outlined"
                action={
                  <Button size="small" onClick={() => setChunkSeconds(selectedModel.live_chunk)}>
                    改成 {selectedModel.live_chunk}s
                  </Button>
                }
              >
                <Typography variant="body2">
                  <strong>{selectedModel.id}</strong> 在 CPU 上轉一段 {chunkSeconds}s 的音訊，
                  所需時間可能超過 {chunkSeconds}s —— 逐字稿會愈落後愈多。
                  建議 chunk 秒數設為 <strong>{selectedModel.live_chunk}s</strong> 以上
                  （代價是每段字幕最多延遲 {selectedModel.live_chunk} 秒才出現）。
                </Typography>
              </Alert>
            )}
            {recordOnly ? (
              <Typography variant="subtitle2">錄製格式</Typography>
            ) : (
              <FormControlLabel
                control={
                  <Checkbox checked={record} onChange={(e) => setRecord(e.target.checked)} />
                }
                label="同步保留原始檔（存到 outputs/）"
              />
            )}
            {willRecord && (
              <Box sx={{ display: 'flex', flexDirection: { xs: 'column', sm: 'row' }, gap: 2, alignItems: { sm: 'center' } }}>
                <ToggleButtonGroup
                  size="small"
                  exclusive
                  value={recordKind}
                  onChange={(_, v) => v && setRecordKind(v)}
                >
                  <ToggleButton value="audio">純音檔</ToggleButton>
                  <ToggleButton value="video">影片（含音訊）</ToggleButton>
                </ToggleButtonGroup>
                {recordKind === 'audio' ? (
                  <FormControl size="small" sx={{ maxWidth: 320, minWidth: 200 }}>
                    <InputLabel>格式</InputLabel>
                    <Select
                      label="格式"
                      value={recordAudioFormat}
                      onChange={(e) => setRecordAudioFormat(e.target.value as 'm4a' | 'mp3' | 'wav')}
                    >
                      <MenuItem value="m4a">m4a（推薦，不重編）</MenuItem>
                      <MenuItem value="mp3">mp3（重編，相容性最高）</MenuItem>
                      <MenuItem value="wav">wav（無損，檔案大）</MenuItem>
                    </Select>
                  </FormControl>
                ) : (
                  <FormControl size="small" sx={{ maxWidth: 320, minWidth: 200 }}>
                    <InputLabel>格式</InputLabel>
                    <Select
                      label="格式"
                      value={recordVideoFormat}
                      onChange={(e) => setRecordVideoFormat(e.target.value as 'mkv' | 'mp4' | 'ts')}
                    >
                      <MenuItem value="mkv">mkv（推薦，串流斷掉也不會壞）</MenuItem>
                      <MenuItem value="mp4">mp4</MenuItem>
                      <MenuItem value="ts">ts</MenuItem>
                    </Select>
                  </FormControl>
                )}
              </Box>
            )}
            <Alert severity="info" variant="outlined">
              <Typography variant="body2" component="div">
                <strong>meet 端</strong>：URL 需帶 <code>?listen=1</code>（tcp/udp 自動補；srt 用 <code>?mode=listener</code>）。<br />
                <strong>OBS 端</strong>：設定 → 輸出 → 模式：進階 → 錄製 → 類型：<strong>自訂輸出 (FFmpeg)</strong> →
                FFmpeg 輸出類型：<strong>輸出到 URL</strong> → URL 填 <code>tcp://127.0.0.1:9999</code>
                （<em>不要</em>加 <code>?listen=1</code>），容器格式選 <code>mpegts</code>。<br />
                順序：先在這裡按「{recordOnly ? '開始錄影' : '開始監聽'}」，再去 OBS 開始錄製。
              </Typography>
            </Alert>
          </Stack>
        )}

        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 2, alignItems: { sm: 'center' } }}>
          <TextField
            size="small"
            label="輸出資料夾（留空則用預設）"
            value={outputDir}
            onChange={(e) => setOutputDir(e.target.value)}
            placeholder={defaultOutputsDir ?? '/絕對路徑/到/輸出資料夾'}
            fullWidth
            slotProps={{ input: { sx: { fontFamily: 'ui-monospace, monospace', fontSize: 13 } } }}
          />
          <Stack direction="row" spacing={1} useFlexGap sx={{ flexShrink: 0, flexWrap: 'wrap' }}>
            <Tooltip title={outputDir.trim() ? '在檔案總管／Finder 開啟這個資料夾' : '在檔案總管／Finder 開啟預設輸出資料夾'}>
              <span>
                <Button
                  size="small"
                  startIcon={<FolderOpenIcon />}
                  onClick={openOutputDir}
                  disabled={openingOutputDir || (!outputDir.trim() && !defaultOutputsDir)}
                  sx={{ minWidth: 'auto' }}
                >
                  開啟
                </Button>
              </span>
            </Tooltip>
            <Tooltip title="開啟本機原生資料夾選擇對話框">
              <span>
                <Button size="small" onClick={pickOutputDir} disabled={pickingOutputDir} sx={{ minWidth: 'auto' }}>
                  {pickingOutputDir ? '選擇中…' : '選擇…'}
                </Button>
              </span>
            </Tooltip>
            {outputDir && (
              <Button size="small" onClick={() => setOutputDir('')} sx={{ minWidth: 'auto' }}>清除</Button>
            )}
          </Stack>
        </Stack>

        {!recordOnly && <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={2}
          useFlexGap
          sx={{ mb: 1.5, flexWrap: 'wrap', alignItems: { sm: 'center' } }}
        >
          <FormControl size="small" sx={{ minWidth: 180 }}>
            <InputLabel>語言</InputLabel>
            <Select label="語言" value={language} onChange={(e) => setLanguage(e.target.value)}>
              <MenuItem value="zh-TW">繁體中文</MenuItem>
              <MenuItem value="zh-CN">简体中文</MenuItem>
              <MenuItem value="en">English</MenuItem>
              <MenuItem value="ja">日本語</MenuItem>
              <MenuItem value="ko">한국어</MenuItem>
              <MenuItem value="auto">自動偵測</MenuItem>
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 260 }} disabled={models.length === 0}>
            <InputLabel>模型</InputLabel>
            <Select label="模型" value={models.length ? model : ''} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <MenuItem key={m.id} value={m.id}>
                  {m.id} · {m.note}
                  {m.downloading
                    ? `（下載中 ${(m.download_progress * 100).toFixed(0)}%）`
                    : m.cached ? '' : `（未下載 ${m.size}）`}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <Tooltip title="下載或卸載本機的模型權重">
            <Button
              size="small"
              startIcon={<StorageIcon />}
              onClick={() => setManageOpen(true)}
            >
              模型管理
            </Button>
          </Tooltip>
          <FormControlLabel
            control={<Checkbox checked={vad} onChange={(e) => setVad(e.target.checked)} />}
            label="VAD（過濾靜音）"
            sx={{ whiteSpace: 'nowrap' }}
          />
        </Stack>}

        <ModelManager
          open={manageOpen}
          onClose={() => setManageOpen(false)}
          models={models}
          defaultModel={backendDefaultModel}
          liveDefaultModel={backendLiveDefaultModel}
          onChanged={refreshModels}
        />

        {selectedModel && !selectedModel.cached && (
          <Alert
            severity="info"
            variant="outlined"
            sx={{ mb: 2 }}
            action={!selectedModel.downloading && (
              <Button size="small" color="inherit" onClick={() => downloadModel(selectedModel.id)}>
                先下載
              </Button>
            )}
          >
            <Typography variant="body2">
              第一次使用 <strong>{selectedModel.id}</strong> 會先下載約 {selectedModel.size} 的權重，
              這段期間任務會停在開頭不動，屬正常現象。下載完成後就會快取起來，之後不用再等。
            </Typography>
            {selectedModel.downloading && (
              <Box sx={{ mt: 1 }}>
                <LinearProgress
                  variant="determinate"
                  value={selectedModel.download_progress * 100}
                  sx={{ height: 6, borderRadius: 3 }}
                />
                <Typography variant="caption" color="text.secondary">
                  下載中 {(selectedModel.download_progress * 100).toFixed(0)}%
                  （{formatBytes(selectedModel.downloaded_bytes)} / {formatBytes(selectedModel.download_total_bytes)}）
                </Typography>
              </Box>
            )}
          </Alert>
        )}
        {(selectedModel?.cached || recordOnly) && <Box sx={{ mb: 1.5 }} />}

        {mode === 'file' ? (
          <Button
            variant="contained"
            onClick={handleStartFile}
            disabled={files.length === 0 || submitting}
            startIcon={<PlayArrowIcon />}
          >
            {files.length > 1 ? `開始轉錄 ${files.length} 個檔案` : '開始轉錄'}
          </Button>
        ) : (
          <Button
            variant="contained"
            onClick={handleStartLive}
            disabled={!listenUrl || submitting}
            startIcon={recordOnly ? <FiberManualRecordIcon /> : <VideocamIcon />}
            color={recordOnly ? 'error' : 'primary'}
          >
            {recordOnly ? '開始錄影（只錄不轉）' : '開始監聽'}
          </Button>
        )}

        {error && <Alert severity="error" sx={{ mt: 2 }}>錯誤：{error}</Alert>}
      </CardContent>
    </Card>
  )
}

// ~24 s of history at 100 ms per window.
const LEVEL_HISTORY = 240
// Mirrors SILENCE_PEAK in live_worker.py — bars under this are what the
// backend's watchdog counts as silence.
const LEVEL_SILENT_PEAK = 0.003

type LevelState = { peaks: number[]; rms: number[]; silentSeconds: number; version: number }

/** Rolling waveform of the PCM that actually reaches whisper.
 *
 *  Levels arrive ~4x/s. Putting them in React state would re-render the whole
 *  transcript that often, so the SSE handler pushes them into a ref and this
 *  component paints from an animation frame, redrawing only on new data.
 */
function AudioMeter({ levels }: { levels: RefObject<LevelState> }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const theme = useTheme()

  useEffect(() => {
    let raf = 0
    let drawn = -1
    // -60 dBFS reads as the floor; a linear scale would leave speech
    // (peaks around 0.1–0.5) hugging the bottom of the meter.
    const norm = (v: number) => Math.max(0, Math.min(1, (20 * Math.log10(Math.max(v, 1e-4)) + 60) / 60))

    const draw = () => {
      raf = requestAnimationFrame(draw)
      const canvas = canvasRef.current
      const state = levels.current
      if (!canvas || !state || state.version === drawn) return
      drawn = state.version

      const dpr = window.devicePixelRatio || 1
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr)
        canvas.height = Math.round(h * dpr)
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)

      const mid = h / 2
      ctx.strokeStyle = theme.palette.divider
      ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(w, mid); ctx.stroke()

      const barW = 3
      const gap = 1
      const slots = Math.max(1, Math.floor(w / (barW + gap)))
      const peaks = state.peaks.slice(-slots)
      const rms = state.rms.slice(-slots)
      // Newest bar pinned to the right edge, so the trace scrolls leftwards.
      const x0 = w - peaks.length * (barW + gap)

      for (let i = 0; i < peaks.length; i++) {
        const x = x0 + i * (barW + gap)
        const ph = Math.max(1, norm(peaks[i]) * (mid - 2))
        // Per-bar, not per-panel: a red tail against a blue body shows at a
        // glance exactly when the audio died, which a uniform tint hides.
        ctx.fillStyle = peaks[i] < LEVEL_SILENT_PEAK
          ? theme.palette.error.main
          : theme.palette.primary.main
        ctx.globalAlpha = 0.35
        ctx.fillRect(x, mid - ph, barW, ph * 2)
        const rh = Math.max(1, norm(rms[i]) * (mid - 2))
        ctx.globalAlpha = 1
        ctx.fillRect(x, mid - rh, barW, rh * 2)
      }
      ctx.globalAlpha = 1

      // Live silence counter, so a dropout is visible well before the
      // 5-second alert fires.
      if (state.silentSeconds >= 1) {
        const label = `靜音 ${state.silentSeconds.toFixed(1)} 秒`
        ctx.font = '12px system-ui, sans-serif'
        ctx.textAlign = 'right'
        ctx.textBaseline = 'top'
        // Tucked into the top-right on its own plate: the trace runs through
        // the vertical middle, and a flat line is exactly when this shows.
        const tw = ctx.measureText(label).width
        ctx.globalAlpha = 0.85
        ctx.fillStyle = theme.palette.background.paper
        ctx.fillRect(w - tw - 10, 1, tw + 9, 17)
        ctx.globalAlpha = 1
        ctx.fillStyle = theme.palette.error.main
        ctx.fillText(label, w - 6, 4)
      }
    }

    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [levels, theme])

  return <canvas ref={canvasRef} style={{ width: '100%', height: 64, display: 'block' }} />
}

/** Wall clock (unix seconds) that ticks once a second while `active`.
 *
 *  Kept out of JobDetail on purpose: a ticking state there re-rendered the
 *  entire transcript every second. Each consumer below is a leaf, so a tick
 *  repaints a few characters of text and nothing else.
 */
function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    if (!active) return
    setNow(Date.now() / 1000)
    const t = setInterval(() => setNow(Date.now() / 1000), 1000)
    return () => clearInterval(t)
  }, [active])
  return now
}

function StopwatchText({ sw }: { sw: Stopwatch }) {
  const now = useNow(sw.since !== null)
  return <>{formatClock(swRead(sw, now))}</>
}

/** Remaining time: model-based until there's enough real throughput to extrapolate from. */
function EtaText({ estimate, lastEnd, procClock }: { estimate: Estimate; lastEnd: number; procClock: Stopwatch }) {
  const now = useNow(procClock.since !== null)
  const processingSeconds = swRead(procClock, now)
  const progress = estimate.duration_seconds > 0 ? Math.min(1, lastEnd / estimate.duration_seconds) : 0
  const remaining = lastEnd >= 30 && processingSeconds > 0
    ? Math.max(0, (processingSeconds / lastEnd) * (estimate.duration_seconds - lastEnd))
    : Math.max(0, estimate.eta_seconds * (1 - progress))
  return <>{formatDuration(remaining)}</>
}

// Rows per transcript block. Segments are append-only within a job, so every
// block but the last is frozen: memo skips it on re-render, and the browser
// skips its layout/paint while it's scrolled out of view.
const SEGMENT_BLOCK = 50

const SegmentBlock = memo(
  function SegmentBlock({ items }: { items: Segment[] }) {
    return (
      <div className="seg-block">
        {items.map((s, i) => (
          <div className="seg" key={i}>
            <span className="seg-ts">[{formatTs(s.start)}]</span>
            <span className="seg-text">{s.text}</span>
          </div>
        ))}
      </div>
    )
  },
  // Same first segment + same length ⇒ same rows (append-only), and avoids
  // comparing a freshly sliced array by identity.
  (a, b) => a.items.length === b.items.length && a.items[0] === b.items[0],
)

/** The transcript body. Plain DOM rather than MUI Stack/Typography per row:
 *  a multi-hour meeting has thousands of rows, and per-row components were the
 *  bulk of every re-render. */
const TranscriptList = memo(function TranscriptList({ segments }: { segments: Segment[] }) {
  const blocks = []
  for (let i = 0; i < segments.length; i += SEGMENT_BLOCK) {
    blocks.push(<SegmentBlock key={i} items={segments.slice(i, i + SEGMENT_BLOCK)} />)
  }
  return <>{blocks}</>
})

const JobDetail = memo(function JobDetail({ jobId, onChange, onOpenJob, onMissing, onCancelPendingChange }: {
  jobId: string
  onChange: () => void
  onOpenJob: (id: string) => void
  onMissing: () => void
  onCancelPendingChange?: (pending: boolean) => void
}) {
  const [estimate, setEstimate] = useState<Estimate | null>(null)
  const [info, setInfo] = useState<Info | null>(null)
  const [segments, setSegments] = useState<Segment[]>([])
  const [status, setStatus] = useState<JobStatus>('queued')
  const [error, setError] = useState<string | null>(null)
  // Non-fatal problems (e.g. one live chunk failed to transcribe); the job carries on.
  const [warning, setWarning] = useState<string | null>(null)
  const [filename, setFilename] = useState<string>('')
  const [live, setLive] = useState<boolean>(false)
  const [listenUrl, setListenUrl] = useState<string | null>(null)
  const [listening, setListening] = useState<boolean>(false)
  const [receiving, setReceiving] = useState<boolean>(false)
  const [recordPath, setRecordPath] = useState<string | null>(null)
  const [recordKind, setRecordKind] = useState<'audio' | 'video' | null>(null)
  // false: OBS record-only job — no transcript, offer to transcribe the file instead.
  const [transcribe, setTranscribe] = useState<boolean>(true)
  const [sourceJobId, setSourceJobId] = useState<string | null>(null)
  // Measured by the backend (ffprobe) once the recording is final.
  const [recordingSeconds, setRecordingSeconds] = useState<number | null>(null)
  // Live-only: the stream dropped and the worker is holding the port open for
  // OBS to reconnect, and how far whisper is behind the incoming audio.
  const [waitingReconnect, setWaitingReconnect] = useState<boolean>(false)
  const [reconnects, setReconnects] = useState<number>(0)
  const [backlog, setBacklog] = useState<number>(0)
  // Waveform samples live in a ref, not state — see AudioMeter. Only the
  // silent/audible flip (a rare, durable event) is worth a re-render.
  const levelsRef = useRef<LevelState>({ peaks: [], rms: [], silentSeconds: 0, version: 0 })
  const [audioSilent, setAudioSilent] = useState<boolean>(false)
  const [outputPath, setOutputPath] = useState<string | null>(null)
  const [openingDir, setOpeningDir] = useState(false)
  // Live: time OBS has actually been streaming in (reconnect gaps excluded).
  // File: time the worker has spent transcribing (pauses excluded).
  const [recClock, setRecClock] = useState<Stopwatch>(STOPWATCH_ZERO)
  const [procClock, setProcClock] = useState<Stopwatch>(STOPWATCH_ZERO)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const autoScrollRef = useRef(true)
  const sseAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    setEstimate(null); setInfo(null); setSegments([]); setError(null); setWarning(null); setStatus('queued'); setListening(false); setReceiving(false)
    setWaitingReconnect(false); setReconnects(0); setBacklog(0); setAudioSilent(false)
    setRecClock(STOPWATCH_ZERO); setProcClock(STOPWATCH_ZERO)
    levelsRef.current = { peaks: [], rms: [], silentSeconds: 0, version: 0 }
    const ctrl = new AbortController()
    sseAbortRef.current = ctrl
    fetch(`/api/jobs/${jobId}`, { signal: ctrl.signal }).then(async (r) => {
      if (r.status === 404) { onMissing(); return }
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const j = await r.json()
      setFilename(j.filename || '')
      setLive(!!j.live)
      setListenUrl(j.listen_url || null)
      setRecordPath(j.record_path || null)
      setRecordKind(j.record_kind || null)
      setTranscribe(j.transcribe !== false)
      setSourceJobId(j.source_job_id || null)
      setRecordingSeconds(typeof j.recording_seconds === 'number' ? j.recording_seconds : null)
      setOutputPath(j.output_path || null)
    }).catch((e: Error) => {
      if (e.name !== 'AbortError') setError(e.message)
    })
    ;(async () => {
      try {
        const res = await fetch(`/api/jobs/${jobId}/events`, { signal: ctrl.signal })
        // A 404 body is JSON, not an event stream; the job fetch above
        // already handles the missing-job case.
        if (!res.ok || !res.body) return
        const reader = res.body.getReader()
        const decoder = new TextDecoder('utf-8')
        let buf = ''
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const parts = buf.split('\n\n')
          buf = parts.pop() ?? ''
          // One state update per network read, not per segment: opening a
          // long job replays thousands of segments, and appending them one by
          // one copies the whole array each time.
          const newSegments: Segment[] = []
          for (const chunk of parts) {
            const line = chunk.split('\n').find((l) => l.startsWith('data: '))
            if (!line) continue
            const ev = JSON.parse(line.slice(6))
            // The synthetic state the backend appends after replay has no ts;
            // only real, stamped events drive the timers.
            if (typeof ev.ts === 'number') {
              const ts = ev.ts as number
              if (ev.type === 'receiving' || ev.type === 'reconnected') setRecClock((w) => swStart(w, ts))
              else if (ev.type === 'disconnected') setRecClock((w) => swStop(w, ts))
              else if (ev.type === 'state') {
                if (ev.status === 'running') setProcClock((w) => swStart(w, ts))
                else {
                  setProcClock((w) => swStop(w, ts))
                  if (TERMINAL_STATUSES.includes(ev.status)) setRecClock((w) => swStop(w, ts))
                }
              }
            }
            if (ev.type === 'estimate') setEstimate(ev)
            else if (ev.type === 'info') setInfo(ev)
            else if (ev.type === 'listening') setListening(true)
            else if (ev.type === 'receiving') { setReceiving(true); setWaitingReconnect(false) }
            else if (ev.type === 'disconnected') { setWaitingReconnect(true); setAudioSilent(false) }
            else if (ev.type === 'reconnected') {
              setWaitingReconnect(false)
              setReconnects((n) => n + 1)
              if (ev.record_path) setRecordPath(ev.record_path)
            }
            else if (ev.type === 'level') {
              const st = levelsRef.current
              st.peaks = [...st.peaks, ...ev.peaks].slice(-LEVEL_HISTORY)
              st.rms = [...st.rms, ...ev.rms].slice(-LEVEL_HISTORY)
              st.silentSeconds = ev.silent_seconds
              st.version++
            }
            else if (ev.type === 'audio_silent') setAudioSilent(!!ev.silent)
            else if (ev.type === 'backlog') setBacklog(ev.lagging ? ev.seconds : 0)
            else if (ev.type === 'segment') newSegments.push({ start: ev.start, end: ev.end, text: ev.text })
            else if (ev.type === 'state') {
              setStatus(ev.status)
              if (ev.error) setError(ev.error)
              onChange()
            }
            else if (ev.type === 'error') setError(ev.message)
            else if (ev.type === 'warning') setWarning(ev.message)
          }
          if (newSegments.length) setSegments((prev) => prev.concat(newSegments))
        }
      } catch (e: unknown) {
        if ((e as Error).name !== 'AbortError') setError((e as Error).message)
      }
    })()
    return () => ctrl.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId])

  useEffect(() => {
    const el = transcriptRef.current
    if (!el || !autoScrollRef.current) return
    el.scrollTop = el.scrollHeight
  }, [segments])

  const handleScroll = () => {
    const el = transcriptRef.current
    if (!el) return
    autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
  }

  const [pendingAction, setPendingAction] = useState<'pause' | 'resume' | 'cancel' | null>(null)
  const action = async (a: 'pause' | 'resume' | 'cancel') => {
    setPendingAction(a)
    // For live jobs: stop syncing immediately and do NOT lock navigation.
    // The user explicitly wants the task page unlocked the moment they press stop,
    // and all backend↔frontend sync (SSE) terminated.
    if (a === 'cancel' && live) {
      sseAbortRef.current?.abort()
      setStatus('cancelled')
      setListening(false)
      setRecClock((w) => swStop(w, Date.now() / 1000))
    }
    // For file jobs we still surface the (brief) cancel-pending state so the
    // user knows the worker is winding down — but we no longer block the UI
    // for live jobs.
    if (a === 'cancel' && !live) onCancelPendingChange?.(true)
    try {
      const r = await fetch(`/api/jobs/${jobId}/${a}`, { method: 'POST' })
      if (!r.ok) {
        const data = await r.json().catch(() => ({}))
        throw new Error(typeof data?.detail === 'string' ? data.detail : `HTTP ${r.status}`)
      }
      onChange()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setPendingAction(null)
      if (a === 'cancel' && !live) onCancelPendingChange?.(false)
    }
  }

  // Safety net: if this JobDetail unmounts while a cancel is pending (e.g.
  // user navigated away despite the guard), make sure the App-level lock
  // doesn't get stuck on.
  useEffect(() => {
    return () => { onCancelPendingChange?.(false) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const lastEnd = segments.length ? segments[segments.length - 1].end : 0
  const progress = estimate && estimate.duration_seconds > 0 ? Math.min(1, lastEnd / estimate.duration_seconds) : 0
  // Built on click: joining thousands of segments on every render was waste.
  const handleCopy = () => navigator.clipboard.writeText(segments.map((s) => s.text).join('\n'))

  // The backend knows the job's folder; let it open it directly so we never
  // have to string-manipulate paths (Windows separators, trailing slashes…).
  const openJobDir = async () => {
    setOpeningDir(true)
    try {
      const r = await fetch(`/api/jobs/${jobId}/reveal`, { method: 'POST' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setOpeningDir(false)
    }
  }

  const jobDir = outputPath ? outputPath.replace(/[/\\][^/\\]*$/, '') : null

  const isActive = status === 'running' || status === 'paused'

  return (
    <Stack spacing={2}>
      <Card>
        <CardContent>
          <Stack direction="row" spacing={2} sx={{ mb: 2, alignItems: 'flex-start', justifyContent: 'space-between' }}>
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="h6" noWrap>{filename}</Typography>
              <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'ui-monospace, monospace' }}>
                job: {jobId}
              </Typography>
            </Box>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexShrink: 0 }}>
              {live && (recClock.since !== null || recClock.accum > 0) && (
                <Tooltip title="總錄製時間（OBS 實際串流進來的時間，不含斷線等待）">
                  <Chip
                    size="small"
                    icon={<FiberManualRecordIcon />}
                    label={<StopwatchText sw={recClock} />}
                    color={recClock.since !== null ? 'error' : 'default'}
                    variant={recClock.since !== null ? 'filled' : 'outlined'}
                    sx={{ fontFamily: 'ui-monospace, monospace' }}
                  />
                </Tooltip>
              )}
              {!live && (procClock.since !== null || procClock.accum > 0) && (
                <Tooltip title="已花費的轉錄時間（不含暫停）">
                  <Chip
                    size="small"
                    label={<>⏱ <StopwatchText sw={procClock} /></>}
                    variant="outlined"
                    sx={{ fontFamily: 'ui-monospace, monospace' }}
                  />
                </Tooltip>
              )}
              {!transcribe && <Chip size="small" variant="outlined" label="只錄影" />}
              <Chip
                label={status}
                color={statusColor(status) as 'primary' | 'success' | 'error' | 'warning' | 'default'}
                sx={{ textTransform: 'uppercase', fontSize: 11 }}
                size="small"
              />
            </Stack>
          </Stack>

          {isActive && estimate && (
            <Box sx={{ mb: 2 }}>
              <LinearProgress
                variant="determinate"
                value={progress * 100}
                sx={{ height: 6, borderRadius: 3 }}
              />
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ display: 'block', mt: 0.5, fontFamily: 'ui-monospace, monospace' }}
              >
                已轉錄 {formatClock(lastEnd)} / {formatClock(estimate.duration_seconds)}
                （{(progress * 100).toFixed(0)}%） · 已花 <StopwatchText sw={procClock} />
                {' '}· 剩餘 ~<EtaText estimate={estimate} lastEnd={lastEnd} procClock={procClock} />
              </Typography>
            </Box>
          )}
          {!live && status === 'done' && procClock.accum > 0 && (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
              轉錄完成，共花 {formatClock(procClock.accum)}
              {estimate && ` · 音檔長度 ${formatClock(estimate.duration_seconds)}`}
            </Typography>
          )}

          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
            {!live && status === 'running' && (
              <Button
                startIcon={<PauseIcon />}
                onClick={() => action('pause')}
                disabled={pendingAction !== null}
              >
                {pendingAction === 'pause' ? '暫停中…' : '暫停'}
              </Button>
            )}
            {!live && status === 'paused' && (
              <Button
                startIcon={<PlayArrowIcon />}
                onClick={() => action('resume')}
                disabled={pendingAction !== null}
              >
                {pendingAction === 'resume' ? '繼續中…' : '繼續'}
              </Button>
            )}
            {isActive && (
              <Button
                color="error"
                variant="contained"
                startIcon={<StopIcon />}
                onClick={() => action('cancel')}
                disabled={pendingAction !== null}
              >
                {pendingAction === 'cancel'
                  ? (live ? '停止中…' : '終止中…')
                  : (live ? '停止監聽' : '終止')}
              </Button>
            )}
            {transcribe && (
              <Button startIcon={<ContentCopyIcon />} onClick={handleCopy} disabled={!segments.length}>
                複製全文
              </Button>
            )}
            <Tooltip title={jobDir ?? ''}>
              <span>
                <Button startIcon={<FolderOpenIcon />} onClick={openJobDir} disabled={!jobDir || openingDir}>
                  開啟資料夾
                </Button>
              </span>
            </Tooltip>
            {transcribe && (
              <Button
                component="a"
                href={`/api/jobs/${jobId}/output`}
                download
                startIcon={<DownloadIcon />}
                disabled={status !== 'done' && segments.length === 0}
              >
                下載 .md
              </Button>
            )}
            {recordPath && (
              <Button
                component="a"
                href={`/api/jobs/${jobId}/recording`}
                download
                startIcon={<DownloadIcon />}
                disabled={isActive}
              >
                {recordKind === 'audio' ? '下載音檔' : '下載錄影'}
              </Button>
            )}
          </Stack>
          {sourceJobId && (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
              由錄影任務轉出：
              <Button size="small" onClick={() => onOpenJob(sourceJobId)} sx={{ minWidth: 0, py: 0 }}>
                {sourceJobId}
              </Button>
            </Typography>
          )}
        </CardContent>
      </Card>

      {error && <Alert severity="error">錯誤：{error}</Alert>}
      {warning && (
        <Alert severity="warning" onClose={() => setWarning(null)}>注意：{warning}</Alert>
      )}

      {pendingAction === 'cancel' && (
        <Alert severity="warning">
          {live
            ? '正在停止監聽…等待 ffmpeg 結束並釋放監聽埠（最多 5 秒）。在此期間請不要重複按按鈕。'
            : '正在終止任務…等待 worker 行程結束（最多 5 秒）。'}
        </Alert>
      )}

      {live && (
        <Alert severity="info" icon={<VideocamIcon />}>
          {transcribe ? '🔴 直播模式' : '🎬 只錄影模式（不轉逐字稿）'} · 監聽：<code>{listenUrl}</code>{' '}
          {!isActive
            ? status === 'error'
              ? '（❌ 串流異常已結束）'
              : status === 'cancelled'
                ? '（🛑 已手動停止）'
                : receiving
                  ? '（🛑 OBS 已中斷且未在寬限期內重連，串流結束）'
                  : '（已結束，未收到任何音訊）'
            : waitingReconnect
              ? '（⏳ OBS 已中斷，監聽埠仍開著，等待重新連線…）'
              : receiving
                ? (transcribe ? '（🎧 已接收到 OBS 音訊串流）' : '（🎬 錄影中，已接收到 OBS 串流）')
                : listening
                  ? '（已就緒，等待 OBS 連入或音訊…）'
                  : transcribe ? '（啟動中，模型載入後會開始監聽）' : '（啟動中…）'}
          {(recClock.since !== null || recClock.accum > 0) && (
            <Box sx={{ mt: 0.5 }}>
              ⏱️ 總錄製時間：<strong style={{ fontFamily: 'ui-monospace, monospace' }}><StopwatchText sw={recClock} /></strong>
              {isActive && waitingReconnect && '（斷線中，暫停計時）'}
            </Box>
          )}
          {reconnects > 0 && (
            <Box sx={{ mt: 0.5 }}>🔁 已重新連線 {reconnects} 次（每次重連的錄影／錄音會另存成編號檔）</Box>
          )}
          {recordPath && (
            <Box sx={{ mt: 0.5 }}>
              {recordKind === 'audio'
                ? (transcribe ? '🎙️ 同步錄音' : '🎙️ 錄音檔')
                : (transcribe ? '🎬 同步錄影' : '🎬 錄影檔')}：<code>{recordPath}</code>
            </Box>
          )}
        </Alert>
      )}
      {live && isActive && receiving && (
        <Card variant="outlined">
          <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.5 }}>
              <Typography variant="caption" color="text.secondary">
                收音監測 · {transcribe ? '進到 whisper 的音訊波形' : '串流的音訊波形'}（最近 24 秒）
              </Typography>
              <Chip
                size="small"
                label={audioSilent ? '無聲' : '有聲音'}
                color={audioSilent ? 'error' : 'success'}
                variant={audioSilent ? 'filled' : 'outlined'}
              />
            </Box>
            <AudioMeter levels={levelsRef} />
          </CardContent>
        </Card>
      )}
      {live && isActive && audioSilent && (
        <Alert severity="error" variant="outlined">
          🔇 串流有進來，但音訊全是靜音——{transcribe ? '這段時間的逐字稿會是空的' : '錄下來的這段會沒有聲音'}。
          常見原因：OBS 的音訊來源停止供應樣本（macOS 的螢幕／應用程式音訊擷取在
          輸出裝置變更時會這樣，例如剛接上耳機），或來源被靜音／推錯軌。
          處理方式：對 OBS 該音訊來源按右鍵 →「屬性」→「確定」重建擷取，不必重開 OBS。
        </Alert>
      )}
      {live && isActive && backlog > 0 && (
        <Alert severity="warning" variant="outlined">
          ⚠️ 轉錄跟不上串流，目前落後約 {Math.round(backlog)} 秒的音訊。
          串流本身不受影響（不會再被拖慢或斷線），但逐字稿會延遲；
          落後持續增加時請改用更快的模型或加大 chunk 秒數。
        </Alert>
      )}
      {estimate && !info && (
        <Alert severity="info" variant="outlined">
          音檔長度：{formatDuration(estimate.duration_seconds)} · 預估處理時間：~{formatDuration(estimate.eta_seconds)}
          （{estimate.model} / {estimate.device} / {estimate.compute}）
        </Alert>
      )}
      {info && (
        <Alert severity="success" variant="outlined">
          語言：{info.language}（{(info.language_probability * 100).toFixed(0)}%） · 時長：{formatDuration(info.duration)} · 段落：{segments.length}
          {estimate && isActive && (
            <> · 進度：{(progress * 100).toFixed(0)}% · 剩餘：~<EtaText estimate={estimate} lastEnd={lastEnd} procClock={procClock} /></>
          )}
        </Alert>
      )}

      {recordPath && TERMINAL_STATUSES.includes(status) && (
        <TranscribeRecordingPanel
          jobId={jobId}
          recordOnly={!transcribe}
          durationSeconds={recordingSeconds ?? recClock.accum}
          onOpenJob={onOpenJob}
        />
      )}

      {transcribe && <Card>
        <Box
          ref={transcriptRef}
          onScroll={handleScroll}
          sx={{
            p: 2,
            minHeight: 240,
            maxHeight: '60vh',
            overflowY: 'auto',
            fontSize: 15,
            lineHeight: 1.8,
            // Row styling lives here once, so rows can be bare elements.
            '& .seg-block': {
              // Off-screen blocks skip layout and paint; `auto` remembers each
              // block's real height once rendered, so scrolling stays steady.
              contentVisibility: 'auto',
              containIntrinsicSize: 'auto 1600px',
            },
            '& .seg': { display: 'flex', gap: 1.5, py: 0.5 },
            '& .seg-ts': {
              typography: 'caption',
              color: 'text.secondary',
              fontFamily: 'ui-monospace, monospace',
              mt: '4px',
              flexShrink: 0,
            },
            '& .seg-text': { typography: 'body1', flex: 1, minWidth: 0, overflowWrap: 'anywhere' },
          }}
        >
          {segments.length === 0 && (
            <Typography color="text.secondary" sx={{ textAlign: 'center', py: 5 }}>
              尚無內容
            </Typography>
          )}
          <TranscriptList segments={segments} />
          {status === 'paused' && (
            <Typography color="text.secondary" sx={{ pt: 1, fontStyle: 'italic' }}>已暫停</Typography>
          )}
          {status === 'running' && (
            <Typography color="text.secondary" sx={{ pt: 1, fontStyle: 'italic' }}>轉錄中…</Typography>
          )}
        </Box>
      </Card>}
    </Stack>
  )
})

/**
 * Turn a finished job's recording into a transcript, as a new file job.
 *
 * The follow-up to a record-only OBS job; on a live job that also transcribed,
 * it re-transcribes the recording with a model too slow for live mode.
 */
function TranscribeRecordingPanel({ jobId, recordOnly, durationSeconds, onOpenJob }: {
  jobId: string
  recordOnly: boolean
  durationSeconds: number
  onOpenJob: (id: string) => void
}) {
  const [models, setModels] = useState<ModelInfo[]>([])
  const [model, setModel] = useState('')
  const [language, setLanguage] = useState(() => loadNewJobPrefs().language)
  const [derived, setDerived] = useState<JobSummary[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Record-only jobs exist to be transcribed, so the panel is always open
  // for them; for live jobs it's an optional extra behind a button.
  const [expandedByUser, setExpanded] = useState(false)
  const expanded = recordOnly || expandedByUser

  useEffect(() => {
    const ctrl = new AbortController()
    ;(async () => {
      try {
        const [mr, jr] = await Promise.all([
          fetch('/api/models', { signal: ctrl.signal }),
          fetch('/api/jobs', { signal: ctrl.signal }),
        ])
        if (mr.ok) {
          const data = await mr.json()
          setModels(data.models ?? [])
          // The file-transcription default (large-v3 unless overridden): a
          // recording has no real-time constraint, so the accurate one fits.
          setModel((cur) => cur || data.default || '')
        }
        if (jr.ok) {
          const data = await jr.json()
          setDerived((data.jobs as JobSummary[]).filter((j) => j.source_job_id === jobId))
        }
      } catch { /* backend offline — the panel stays empty */ }
    })()
    return () => ctrl.abort()
  }, [jobId])

  const selected = models.find((m) => m.id === model) ?? null
  const eta = (m: ModelInfo) => (durationSeconds > 0 ? formatDuration(durationSeconds * m.rtf) : null)

  const start = async () => {
    setSubmitting(true); setError(null)
    const form = new FormData()
    if (model) form.append('model', model)
    if (language) form.append('language', language)
    try {
      const r = await fetch(`/api/jobs/${jobId}/transcribe`, { method: 'POST', body: form })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : `HTTP ${r.status}`)
      onOpenJob(data.id)
    } catch (e) {
      setError((e as Error).message)
      setSubmitting(false)
    }
  }

  if (!expanded) {
    return (
      <Box>
        <Button size="small" startIcon={<PlayArrowIcon />} onClick={() => setExpanded(true)}>
          用其他模型重新轉錄錄影…
        </Button>
      </Box>
    )
  }

  return (
    <Card variant="outlined">
      <CardContent>
        <Typography variant="subtitle1" sx={{ fontWeight: 500, mb: 0.5 }}>
          {recordOnly ? '把錄影轉成逐字稿' : '用其他模型重新轉錄錄影'}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          {recordOnly
            ? '錄影已存好。選一個模型，會建立一個轉檔案的任務，逐字稿存到同一個資料夾的 transcript.md。'
            : '直播時為了跟上串流只能用小模型；錄影存好後可以用較準的模型再轉一次，存成 transcript.<模型>.md，原本的逐字稿保留。'}
          {durationSeconds > 0 && ` 錄影長度約 ${formatDuration(durationSeconds)}。`}
        </Typography>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} useFlexGap sx={{ flexWrap: 'wrap', alignItems: { sm: 'center' } }}>
          <FormControl size="small" sx={{ minWidth: 300 }} disabled={models.length === 0}>
            <InputLabel>模型</InputLabel>
            <Select label="模型" value={models.length ? model : ''} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <MenuItem key={m.id} value={m.id}>
                  {m.id} · {m.note}
                  {eta(m) && ` · 約 ${eta(m)}`}
                  {m.cached ? '' : `（未下載 ${m.size}）`}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 160 }}>
            <InputLabel>語言</InputLabel>
            <Select label="語言" value={language} onChange={(e) => setLanguage(e.target.value)}>
              <MenuItem value="zh-TW">繁體中文</MenuItem>
              <MenuItem value="zh-CN">简体中文</MenuItem>
              <MenuItem value="en">English</MenuItem>
              <MenuItem value="ja">日本語</MenuItem>
              <MenuItem value="ko">한국어</MenuItem>
              <MenuItem value="auto">自動偵測</MenuItem>
            </Select>
          </FormControl>
          <Button variant="contained" startIcon={<PlayArrowIcon />} onClick={start} disabled={!model || submitting}>
            {submitting ? '建立中…' : '轉成逐字稿'}
          </Button>
        </Stack>
        {selected && !selected.cached && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
            第一次使用 {selected.id} 會先下載約 {selected.size} 的權重，任務會先停在開頭一段時間。
          </Typography>
        )}
        {derived.length > 0 && (
          <Box sx={{ mt: 2 }}>
            <Typography variant="caption" color="text.secondary">已從這份錄影建立的逐字稿任務：</Typography>
            <Stack direction="row" spacing={1} useFlexGap sx={{ mt: 0.5, flexWrap: 'wrap' }}>
              {derived.map((j) => (
                <Chip
                  key={j.id}
                  size="small"
                  label={`${j.model ?? ''} · ${j.status}`}
                  color={statusColor(j.status) as 'primary' | 'success' | 'error' | 'warning' | 'default'}
                  variant="outlined"
                  onClick={() => onOpenJob(j.id)}
                />
              ))}
            </Stack>
          </Box>
        )}
        {error && <Alert severity="error" sx={{ mt: 2 }}>錯誤：{error}</Alert>}
      </CardContent>
    </Card>
  )
}

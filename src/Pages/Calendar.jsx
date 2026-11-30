import { useEffect, useMemo, useState } from 'react'
import { del, get, set } from 'idb-keyval'
import { deleteExamFromCloud, getExamsFromCloud, saveExamToCloud } from '../services/cloudFiles'
import {
  ArrowDownToLine, BookOpen, CalendarDays, Check, ChevronDown,
  ChevronLeft, ChevronRight, Clock3, FileText, Filter, MapPin,
  Pencil, Plus, Search, ShieldCheck, Sparkles, Trash2, Upload, X,
} from 'lucide-react'
import './Calendar.css'

const DB_KEY = 'govexam-tracker-exams-v1'
const STATUSES = ['Applied', 'Admit Card Out', 'Exam Completed', 'Result Awaited']
const statusClass = {
  Applied: 'status-applied',
  'Admit Card Out': 'status-admit',
  'Exam Completed': 'status-completed',
  'Result Awaited': 'status-result',
}
const pad = (n) => String(n).padStart(2, '0')
const asDateKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const parseDay = (value) => value ? new Date(`${value}T00:00:00`) : null
const fmt = (value, options = { month: 'short', day: 'numeric', year: 'numeric' }) => value ? parseDay(value).toLocaleDateString('en-IN', options) : 'â€”'
const safeText = (value) => value?.trim() || ''
function getExamTarget(exam) {
  const date = parseDay(exam.examDate)
  if (!date) return null
  const time = exam.shift?.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i)
  let hours = time ? Number(time[1]) : 9
  const minutes = time ? Number(time[2]) : 0
  const meridiem = time?.[3]?.toUpperCase()
  if (meridiem === 'PM' && hours < 12) hours += 12
  if (meridiem === 'AM' && hours === 12) hours = 0
  date.setHours(hours, minutes, 0, 0)
  return date
}

function seedExams() {
  const now = new Date()
  const today = asDateKey(now)
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 16)
  const currentMonthSample = new Date(now.getFullYear(), now.getMonth(), Math.max(1, Math.min(22, now.getDate() - 2)))
  return [
    {
      id: crypto.randomUUID(), name: 'IBPS PO Prelims', body: 'Institute of Banking Personnel Selection', post: 'Probationary Officer',
      registration: 'IBPS26PO184209', examDate: asDateKey(nextMonth), shift: '09:00 AM â€“ 10:00 AM', center: 'St. Josephâ€™s College, Bengaluru',
      status: 'Admit Card Out', admitDate: today, deadline: '', hallTicket: null, applicationPdf: null,
    },
    {
      id: crypto.randomUUID(), name: 'SBI Clerk 2026', body: 'State Bank of India', post: 'Junior Associate',
      registration: 'SBIJA26KA090317', examDate: asDateKey(currentMonthSample), shift: '02:00 PM â€“ 03:00 PM', center: 'Government PU College, Mysuru',
      status: 'Exam Completed', admitDate: '', deadline: today, hallTicket: null, applicationPdf: null,
    },
  ]
}

function Calendar() {
  const [exams, setExams] = useState([])
  const [loaded, setLoaded] = useState(false)
  const [now, setNow] = useState(0)
  const [todayKey, setTodayKey] = useState('')
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1))
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('All')
  const [modal, setModal] = useState(null)
  const [editing, setEditing] = useState(null)
  const [selectedDate, setSelectedDate] = useState('')
  const [notice, setNotice] = useState('')
  const [savingExam, setSavingExam] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(null)

  useEffect(() => {
    let mounted = true
    async function loadExams() {
      try {
        let saved = await get(DB_KEY).catch(() => undefined)
        let remote = await getExamsFromCloud()
        if (remote.length === 0 && !Array.isArray(saved)) {
          saved = seedExams()
          await set(DB_KEY, saved)
        }
        const knownIds = new Set(remote.map((exam) => exam.id || exam._id))
        for (const legacyExam of Array.isArray(saved) ? saved : []) {
          const id = legacyExam.id || legacyExam._id
          if (id && knownIds.has(id)) continue
          const migrated = await saveExamToCloud({ ...legacyExam, id }, null)
          remote = [...remote, migrated]
          if (migrated.id) knownIds.add(migrated.id)
        }
        await del(DB_KEY).catch(() => {})
        if (mounted) setExams(remote)
      } catch (loadError) {
        if (mounted) {
          setNotice(loadError.message || 'Could not connect to the exam tracker.')
          setExams([])
        }
      } finally {
        if (mounted) setLoaded(true)
      }
    }
    void loadExams()
    const updateClock = () => {
      const currentTime = Date.now()
      setNow(currentTime)
      setTodayKey(asDateKey(new Date(currentTime)))
    }
    const firstTick = window.setTimeout(updateClock, 0)
    const timer = window.setInterval(updateClock, 1000)
    return () => { mounted = false; window.clearTimeout(firstTick); window.clearInterval(timer) }
  }, [])

  useEffect(() => {
    if (!notice) return
    const id = setTimeout(() => setNotice(''), 3500)
    return () => clearTimeout(id)
  }, [notice])

  const upcoming = useMemo(() => exams.filter((exam) => getExamTarget(exam)?.getTime() > now && exam.status !== 'Exam Completed').sort((a, b) => a.examDate.localeCompare(b.examDate)), [exams, now])
  const upcomingCount = upcoming.length
  const completedCount = exams.filter((exam) => exam.status === 'Exam Completed' || getExamTarget(exam)?.getTime() <= now).length
  const visibleExams = exams.filter((exam) => {
    const search = `${exam.name} ${exam.body} ${exam.post} ${exam.registration}`.toLowerCase().includes(query.toLowerCase())
    const matches = filter === 'All' || (filter === 'Upcoming' ? upcoming.some((item) => item.id === exam.id) : exam.status === 'Exam Completed' || getExamTarget(exam)?.getTime() <= now)
    return search && matches
  })

  function openAdd(date = '') { setEditing(null); setSelectedDate(date); setModal('form') }
  function openEdit(exam) { setEditing(exam); setSelectedDate(''); setModal('form') }
  async function saveExam(exam) {
    const id = editing?.id || crypto.randomUUID()
    const payload = {
      ...exam,
      id,
      removeHallTicket: Boolean(editing?.hallTicket && !exam.hallTicket),
      removeApplicationPdf: Boolean(editing?.applicationPdf && !exam.applicationPdf),
    }
    setSavingExam(true)
    setUploadProgress({ percent: 0, stage: 'starting' })
    try {
      const saved = await saveExamToCloud(payload, editing?.id || null, setUploadProgress)
      setExams((list) => editing
        ? list.map((item) => item.id === editing.id ? saved : item)
        : [saved, ...list])
      setModal(null)
      setNotice(editing ? 'Exam details updated' : 'Exam added to your tracker')
    } catch (saveError) {
      setNotice(saveError.message || 'Could not save the exam.')
    } finally {
      setSavingExam(false)
      window.setTimeout(() => setUploadProgress(null), 2200)
    }
  }
  async function deleteExam(id) {
    const exam = exams.find((item) => item.id === id)
    if (!window.confirm(`Delete ${exam?.name || 'this exam'} and its saved documents? This cannot be undone.`)) return
    try {
      await deleteExamFromCloud(id)
      setExams((list) => list.filter((item) => item.id !== id))
      setModal(null)
      setNotice('Exam removed')
    } catch (deleteError) {
      setNotice(deleteError.message || 'Could not delete the exam.')
    }
  }

  return <div className="govexam-embedded">
    <main className="tracker-main" id="overview">
      <div className="page-wrap">
        <section className="welcome-row"><div><div className="eyebrow"><Sparkles size={14}/> YOUR EXAM JOURNEY, ORGANIZED</div><h1>Good day, aspirant<span className="wave">âœ³</span></h1><p className="intro-copy">One clear view of every application, admit card, and exam ahead.</p></div><button className="primary-button" onClick={() => openAdd()}><Plus size={18}/> Add exam</button></section>

        <section className="countdowns-section" aria-label="Countdowns for all examinations">
          <div className="countdowns-heading"><div><div className="eyebrow"><Clock3 size={14}/> LIVE EXAM COUNTDOWNS</div><h2>Every exam, in focus</h2><p>Each saved examination has its own ticking countdown.</p></div><span className="countdowns-total">{exams.length} {exams.length === 1 ? 'exam' : 'exams'}</span></div>
          {!loaded ? <div className="countdown-card empty-countdown" role="status">Loading your private exam trackerâ€¦</div> : exams.length ? <div className="countdown-list">{exams.slice().sort((a, b) => a.examDate.localeCompare(b.examDate)).map((exam) => <ExamCountdown key={exam.id} exam={exam} now={now} onDetails={() => setModal({ type: 'detail', exam })}/>)}</div> : <div className="countdown-card empty-countdown"><div className="countdown-empty-copy"><span className="countdown-icon"><Clock3 size={18}/></span><div><h2>No exams yet</h2><p>Add your first exam to see its live countdown here.</p></div><button className="light-button" onClick={() => openAdd()}><Plus size={16}/> Add exam</button></div></div>}
        </section>

        <div className="stats-row"><StatCard icon={<CalendarDays size={17}/>} label="TOTAL EXAMS" number={exams.length} hint="In your tracker" color="blue"/><StatCard icon={<Clock3 size={17}/>} label="UPCOMING" number={upcomingCount} hint="Still ahead of you" color="violet"/><StatCard icon={<Check size={17}/>} label="COMPLETED" number={completedCount} hint="Milestones reached" color="green"/><StatCard icon={<FileText size={17}/>} label="DOCUMENTS" number={exams.filter((x) => x.hallTicket || x.applicationPdf).reduce((a, x) => a + Number(Boolean(x.hallTicket)) + Number(Boolean(x.applicationPdf)), 0)} hint="Private in MEGA" color="amber"/></div>

        <div className="calendar-content-grid">
          <section className="calendar-panel" id="calendar">
            <div className="section-heading calendar-section-heading">
              <div><div className="eyebrow">YOUR SCHEDULE</div><h2>Exam calendar</h2><p>Every application milestone in one clear view.</p></div>
              <div className="calendar-controls">
                <strong className="current-month">{month.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}</strong>
                <button className="today-button" onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}>Today</button>
                <button className="round-control" title="Previous month" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><ChevronLeft size={18}/></button>
                <button className="round-control" title="Next month" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><ChevronRight size={18}/></button>
              </div>
            </div>
            <MonthCalendar month={month} exams={exams} todayKey={todayKey} onPickDate={openAdd} onOpenExam={(exam) => setModal({ type: 'detail', exam })}/>
            <div className="calendar-legend"><span><i className="legend-exam"/> Exam date</span><span><i className="legend-admit"/> Admit card</span><span><i className="legend-deadline"/> Application deadline</span><span className="legend-note"><span className="today-indicator"/> Today</span></div>
          </section>
          <AgendaPanel exams={exams} todayKey={todayKey} onOpenExam={(exam) => setModal({ type: 'detail', exam })}/>
        </div>

        <section className="exam-section" id="exams"><div className="section-heading list-heading"><div><div className="eyebrow">STAY ON TOP OF EVERY APPLICATION</div><h2>My examinations <span className="heading-count">{exams.length}</span></h2><p>Your applications and important documents, all in one place.</p></div><button className="primary-button compact" onClick={() => openAdd()}><Plus size={17}/> Add exam</button></div>
          <div className="list-toolbar"><div className="searchbox"><Search size={17}/><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search exams, bodies, or registration no." aria-label="Search exams"/>{query && <button onClick={() => setQuery('')} aria-label="Clear search"><X size={15}/></button>}</div><div className="filter-tabs" aria-label="Filter examinations">{['All', 'Upcoming', 'Completed'].map((tab) => <button key={tab} className={filter === tab ? 'selected' : ''} onClick={() => setFilter(tab)}>{tab}</button>)}</div></div>
          <div className="exam-list">{!loaded ? <div className="empty-list">Loading saved examsâ€¦</div> : visibleExams.map((exam) => <ExamRow key={exam.id} exam={exam} onClick={() => setModal({ type: 'detail', exam })} onEdit={() => openEdit(exam)} onDelete={() => deleteExam(exam.id)}/>)}
            {!visibleExams.length && <div className="empty-list"><span><Filter size={20}/></span><strong>{exams.length ? 'No exams match this view' : 'Your exam list is ready'}</strong><p>{exams.length ? 'Try changing your search or filter.' : 'Add your first exam to start organizing your journey.'}</p>{!exams.length && <button className="primary-button compact" onClick={() => openAdd()}><Plus size={16}/> Add exam</button>}</div>}
          </div>
        </section>
        <footer className="page-footer"><span><ShieldCheck size={14}/> Private workspace storage Â· Files remain behind your sign-in</span><span>GovExam Tracker <span className="footer-dot">Â·</span> Built for your next big step</span></footer>
      </div>
    </main>
    {modal === 'form' && <ExamForm initial={editing} initialDate={selectedDate} onSave={saveExam} saving={savingExam} uploadProgress={uploadProgress} onClose={() => setModal(null)}/>}
    {modal?.type === 'detail' && <ExamDetail exam={modal.exam} now={now} onClose={() => setModal(null)} onEdit={() => openEdit(modal.exam)} onDelete={() => deleteExam(modal.exam.id)}/>}
    {notice && <div role="status" className="toast"><Check size={16}/>{notice}</div>}
  </div>
}

export default Calendar

function Countdown({ target, now }) {
  const seconds = Math.max(0, Math.floor(((target || now) - now) / 1000))
  const parts = [Math.floor(seconds / 86400), Math.floor(seconds % 86400 / 3600), Math.floor(seconds % 3600 / 60), seconds % 60]
  return <div className="timer-grid">{parts.map((value, i) => <div className="timer-part" key={i}><strong>{pad(value)}</strong><span>{['DAYS', 'HOURS', 'MINUTES', 'SECONDS'][i]}</span></div>)}</div>
}

function ExamCountdown({ exam, now, onDetails }) {
  const examTarget = getExamTarget(exam)?.getTime()
  const passed = exam.status === 'Exam Completed' || !examTarget || examTarget <= now
  const target = passed ? now : examTarget
  const countdownLabel = exam.status === 'Exam Completed' ? 'EXAM COMPLETED' : passed ? 'EXAM TIME ELAPSED' : 'LIVE EXAM COUNTDOWN'
  return <article className={`countdown-card exam-countdown ${passed ? 'exam-passed' : ''}`} aria-label={`${exam.name} countdown`}>
    <div className="countdown-main">
      <div className="countdown-label"><span className="countdown-icon"><Clock3 size={17}/></span>{countdownLabel} <span className="countdown-live"><i/>{passed ? 'COUNTDOWN COMPLETE' : 'TICKING NOW'}</span></div>
      <h2>{exam.name}</h2><div className="exam-subtitle">{exam.post || exam.body} <span>Â·</span> {exam.body}</div>
      <div className="countdown-meta"><span><CalendarDays size={15}/>{fmt(exam.examDate, { weekday: 'short', month: 'long', day: 'numeric' })}</span><span><Clock3 size={15}/>{exam.shift || 'Shift not set'}</span><span><MapPin size={15}/>{exam.center || 'Center not set'}</span></div>
    </div>
    <Countdown target={target} now={now}/>
    <div className="countdown-foot"><span className={`status-badge ${statusClass[exam.status]}`}>{exam.status}</span><button onClick={onDetails}>View exam details <ChevronRight size={15}/></button></div>
  </article>
}

function StatCard({ icon, label, number, hint, color }) { return <div className="stat-card"><div className={`stat-icon ${color}`}>{icon}</div><div className="stat-info"><span>{label}</span><div><strong>{number}</strong><small>{hint}</small></div></div></div> }

function useObjectUrl(blob) {
  const [objectUrl, setObjectUrl] = useState('')
  useEffect(() => {
    if (typeof Blob === 'undefined' || !(blob instanceof Blob)) return
    const createdUrl = URL.createObjectURL(blob)
    // This effect mirrors the browser URL allocation and cleanup lifecycle.
    // oxlint-disable-next-line react/set-state-in-effect
    setObjectUrl(createdUrl)
    return () => URL.revokeObjectURL(createdUrl)
  }, [blob])
  return typeof Blob !== 'undefined' && blob instanceof Blob ? objectUrl : ''
}

function buildMonthGrid(year, monthIndex) {
  const start = new Date(year, monthIndex, 1)
  const offset = (start.getDay() + 6) % 7
  const days = new Date(year, monthIndex + 1, 0).getDate()
  return { offset, days, cells: Math.ceil((offset + days) / 7) * 7 }
}

function MonthCalendar({ month, exams, todayKey, onPickDate, onOpenExam }) {
  const { offset, days, cells } = buildMonthGrid(month.getFullYear(), month.getMonth())
  const itemsFor = (key) => exams.flatMap((exam) => [
    exam.examDate === key && { type: 'exam', label: exam.name, exam },
    exam.admitDate === key && { type: 'admit', label: `${exam.name} Â· Admit card`, exam },
    exam.deadline === key && { type: 'deadline', label: `${exam.name} Â· Deadline`, exam },
  ].filter(Boolean))
  return <div className="calendar-grid"><div className="weekday-row">{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => <div key={d}>{d}</div>)}</div><div className="date-grid">{Array.from({ length: cells }, (_, i) => {
    const day = i - offset + 1
    const valid = day > 0 && day <= days
    const date = valid ? new Date(month.getFullYear(), month.getMonth(), day) : null
    const key = date && asDateKey(date)
    const list = key ? itemsFor(key) : []
    return <button key={i} className={`day-cell ${valid ? '' : 'outside'} ${key === todayKey ? 'is-today' : ''}`} onClick={() => valid && onPickDate(key)} disabled={!valid} aria-label={valid ? `${date.toLocaleDateString('en-IN', { dateStyle: 'full' })}${list.length ? `, ${list.length} events` : ''}. Add exam or milestone` : undefined}>
      <span className="day-number">{valid && <>{day}{key === todayKey && <i/>}</>}</span><div className="day-events">{list.slice(0, 3).map((item, idx) => <span key={`${item.type}-${idx}`} className={`event-pill ${item.type}`} title={`${item.label} â€” click for details`} onClick={(e) => { e.stopPropagation(); onOpenExam(item.exam) }}><i/>{item.label}</span>)}{list.length > 3 && <span className="more-events">+{list.length - 3} more</span>}</div>
    </button>
  })}</div></div>
}

function AgendaPanel({ exams, todayKey, onOpenExam }) {
  const events = exams.flatMap((exam) => [
    exam.examDate && { date: exam.examDate, type: 'exam', label: exam.name, exam },
    exam.admitDate && { date: exam.admitDate, type: 'admit', label: `${exam.name} admit card`, exam },
    exam.deadline && { date: exam.deadline, type: 'deadline', label: `${exam.name} application deadline`, exam },
  ].filter(Boolean)).filter((event) => event.date >= todayKey)
    .sort((a, b) => a.date.localeCompare(b.date) || ['deadline', 'admit', 'exam'].indexOf(a.type) - ['deadline', 'admit', 'exam'].indexOf(b.type));

  return (
    <aside className="agenda-panel" aria-label="Upcoming examination dates">
      <div className="agenda-heading">
        <div><div className="eyebrow">UP NEXT</div><h2>Upcoming dates</h2></div>
        <span>{events.length}</span>
      </div>
      <p className="agenda-subtitle">Your next exam and application milestones.</p>
      {events.length ? (
        <div className="agenda-list">
          {events.slice(0, 7).map((event, index) => {
            const date = parseDay(event.date);
            return (
              <button className="agenda-item" key={`${event.exam.id}-${event.type}-${event.date}-${index}`} onClick={() => onOpenExam(event.exam)}>
                <span className={`agenda-date ${event.type}`}><strong>{date.toLocaleDateString('en-IN', { day: '2-digit' })}</strong><small>{date.toLocaleDateString('en-IN', { month: 'short' }).toUpperCase()}</small></span>
                <span className="agenda-event"><strong>{event.label}</strong><small>{event.type === 'exam' ? 'EXAM DAY' : event.type === 'admit' ? 'ADMIT CARD' : 'APPLICATION DEADLINE'}</small></span>
                <ChevronRight size={15}/>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="agenda-empty"><CalendarDays size={20}/><strong>No dates ahead</strong><span>Add an exam or milestone to build your schedule.</span></div>
      )}
      <div className="agenda-footer"><ShieldCheck size={14}/> Dates stay private to your workspace</div>
    </aside>
  );
}

function ExamRow({ exam, onClick, onEdit, onDelete }) {
  const docs = Number(Boolean(exam.hallTicket)) + Number(Boolean(exam.applicationPdf))
  return <article className="exam-row"><div className="exam-date-block"><strong>{parseDay(exam.examDate).toLocaleDateString('en-IN', { day: '2-digit' })}</strong><span>{parseDay(exam.examDate).toLocaleDateString('en-IN', { month: 'short' }).toUpperCase()}</span></div><div className="exam-row-info" onClick={onClick} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && onClick()}><div className="exam-row-title"><h3>{exam.name}</h3><span className={`status-badge ${statusClass[exam.status]}`}>{exam.status}</span></div><p>{exam.body} <span>Â·</span> {exam.post}</p><div className="row-meta"><span><CalendarDays size={13}/>{fmt(exam.examDate, { weekday: 'short', month: 'short', day: 'numeric' })}</span><span><Clock3 size={13}/>{exam.shift || 'Time not set'}</span>{docs > 0 && <span className="doc-chip"><FileText size={13}/>{docs} document{docs !== 1 && 's'}</span>}</div></div><div className="row-documents">{exam.hallTicket && <a href={exam.hallTicket.downloadUrl} target="_blank" rel="noreferrer" download={exam.hallTicket.name || `${exam.name}-hall-ticket.pdf`} title="Download hall ticket" onClick={(e) => e.stopPropagation()}><ArrowDownToLine size={15}/><span>Hall ticket</span></a>}{exam.applicationPdf && <a href={exam.applicationPdf.downloadUrl} target="_blank" rel="noreferrer" download={exam.applicationPdf.name || `${exam.name}-application.pdf`} title="Download application" onClick={(e) => e.stopPropagation()}><ArrowDownToLine size={15}/><span>Application</span></a>}{!docs && <span className="no-docs">No documents</span>}</div><div className="row-actions"><button title="Edit exam" aria-label={`Edit ${exam.name}`} onClick={onEdit}><Pencil size={16}/></button><button title="Delete exam" aria-label={`Delete ${exam.name}`} onClick={onDelete}><Trash2 size={16}/></button></div><button className="row-open" aria-label={`View ${exam.name}`} onClick={onClick}><ChevronRight size={18}/></button></article>
}

function FileField({ label, value, onChange, kind }) {
  const [preview, setPreview] = useState(false)
  const objectUrl = useObjectUrl(value)
  const fileUrl = value?.fileUrl || objectUrl
  return <div className="file-field"><label>{label}<span>PDF only</span></label>{value ? <div className="uploaded-file"><span className="pdf-icon"><FileText size={17}/></span><div className="uploaded-info"><strong>{value.name}</strong><small>{(value.size / 1024 / 1024).toFixed(2)} MB Â· Private in MEGA</small></div><button type="button" className="file-preview" onClick={() => setPreview(true)}>Preview</button><a className="file-preview" href={value.downloadUrl || objectUrl} target="_blank" rel="noreferrer" download={value.name} aria-label={`Download ${label}`}>Download</a><button type="button" className="remove-file" title={`Remove ${label}`} aria-label={`Remove ${label}`} onClick={() => onChange(null)}><X size={16}/></button>{preview && <div className="preview-overlay" onClick={() => setPreview(false)}><div className="preview-dialog" onClick={(e) => e.stopPropagation()}><div className="preview-head"><span>{value.name}</span><button onClick={() => setPreview(false)} aria-label="Close preview"><X size={19}/></button></div><iframe title={`${kind} PDF preview`} src={fileUrl}/></div></div>}</div> : <label className="dropzone" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const file = e.dataTransfer.files?.[0]; if (file) onChange(file) }}><input type="file" accept="application/pdf,.pdf" onChange={(e) => { const file = e.target.files?.[0]; if (file) onChange(file); e.target.value = '' }}/><span className="upload-icon"><Upload size={17}/></span><span><strong>Choose PDF file</strong><small>or drag it here Â· max 20 MB</small></span></label>}</div>
}

function ExamForm({ initial, initialDate, onSave, onClose, saving, uploadProgress }) {
  const [form, setForm] = useState(() => initial ? { ...initial } : { name: '', body: '', post: '', registration: '', examDate: initialDate || '', shift: '', center: '', status: 'Applied', admitDate: '', deadline: '', hallTicket: null, applicationPdf: null })
  const [error, setError] = useState('')
  const update = (key, value) => setForm((current) => ({ ...current, [key]: value }))
  function submit(e) {
    e.preventDefault()
    if (!safeText(form.name) || !safeText(form.body) || !form.examDate) { setError('Add the exam name, conducting body, and exam date.'); return }
    if ([form.hallTicket, form.applicationPdf].some((file) => file && (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')))) { setError('Please upload PDF files only.'); return }
    if ([form.hallTicket, form.applicationPdf].some((file) => file && file.size > 20 * 1024 * 1024)) { setError('Each PDF must be smaller than 20 MB.'); return }
    setError(''); onSave({ ...form, name: safeText(form.name), body: safeText(form.body), post: safeText(form.post), registration: safeText(form.registration), center: safeText(form.center) })
  }
  return <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !saving && onClose()}><section className="modal form-modal" role="dialog" aria-modal="true" aria-labelledby="form-title"><div className="modal-header"><div><span className="modal-kicker">YOUR EXAM RECORD</span><h2 id="form-title">{initial ? 'Edit examination' : 'Add an examination'}</h2><p>Keep your important dates and documents together.</p></div><button className="modal-close" onClick={onClose} aria-label="Close" disabled={saving}><X size={20}/></button></div><form onSubmit={submit}><div className="form-scroll"><div className="form-section-title"><span>01</span><strong>Exam details</strong></div><div className="form-grid"><Field label="Exam name *" placeholder="e.g. SBI PO 2026" value={form.name} onChange={(v) => update('name', v)}/><Field label="Conducting body *" placeholder="e.g. State Bank of India" value={form.body} onChange={(v) => update('body', v)}/><Field label="Post / role" placeholder="e.g. Probationary Officer" value={form.post} onChange={(v) => update('post', v)}/><Field label="Registration / roll number" placeholder="Your registration number" value={form.registration} onChange={(v) => update('registration', v)}/><Field label="Exam date *" type="date" value={form.examDate} onChange={(v) => update('examDate', v)}/><Field label="Shift timing" placeholder="e.g. 09:00 AM â€“ 10:00 AM" value={form.shift} onChange={(v) => update('shift', v)}/><div className="form-field"><label>Application status</label><div className="select-wrap"><select value={form.status} onChange={(e) => update('status', e.target.value)}>{STATUSES.map((status) => <option key={status}>{status}</option>)}</select><ChevronDown size={16}/></div></div><Field label="Exam center / city" placeholder="Center address or city" value={form.center} onChange={(v) => update('center', v)} wide/></div>
      <div className="form-section-title section-spaced"><span>02</span><strong>Other important dates <small>Optional</small></strong></div><div className="form-grid"><Field label="Admit card release" type="date" value={form.admitDate} onChange={(v) => update('admitDate', v)}/><Field label="Application deadline" type="date" value={form.deadline} onChange={(v) => update('deadline', v)}/></div>
      <div className="form-section-title section-spaced"><span>03</span><strong>Document vault <small>Stored privately in MEGA</small></strong></div><div className="files-grid"><FileField label="Hall ticket / admit card" kind="hall ticket" value={form.hallTicket} onChange={(v) => update('hallTicket', v)}/><FileField label="Submitted application" kind="application" value={form.applicationPdf} onChange={(v) => update('applicationPdf', v)}/></div>{uploadProgress && <div className="exam-upload-progress" role="status" aria-live="polite"><span>{uploadProgress.stage || 'Saving'}</span><strong>{uploadProgress.percent || 0}%</strong><progress max="100" value={uploadProgress.percent || 0}/></div>}{error && <div role="alert" className="form-error">{error}</div>}</div><div className="form-footer"><span><ShieldCheck size={14}/> Private files behind your workspace sign-in</span><div><button type="button" className="secondary-button" onClick={onClose} disabled={saving}>Cancel</button><button type="submit" className="primary-button" disabled={saving}><Check size={16}/>{saving ? 'Saving...' : initial ? 'Save changes' : 'Submit exam'}</button></div></div></form></section></div>
}

function Field({ label, type = 'text', placeholder, value, onChange, wide }) { return <div className={`form-field ${wide ? 'wide' : ''}`}><label>{label}</label><input type={type} placeholder={placeholder} value={value || ''} onChange={(e) => onChange(e.target.value)}/></div> }

function ExamDetail({ exam, now, onClose, onEdit, onDelete }) {
  const days = Math.max(0, Math.ceil((getExamTarget(exam).getTime() - now) / 86400000))
  return <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}><section className="modal detail-modal" role="dialog" aria-modal="true" aria-labelledby="detail-title"><div className="detail-top"><div className="detail-mark"><CalendarDays size={21}/></div><button className="modal-close" onClick={onClose} aria-label="Close"><X size={20}/></button></div><span className="modal-kicker">EXAM DETAILS</span><div className="detail-title-row"><div><h2 id="detail-title">{exam.name}</h2><p>{exam.body}</p></div><span className={`status-badge ${statusClass[exam.status]}`}>{exam.status}</span></div><div className="detail-countdown"><div><span>{days === 0 ? 'EXAM DAY' : 'DAYS TO GO'}</span><strong>{days === 0 ? 'Today' : days}</strong></div><div><CalendarDays size={18}/><span>{fmt(exam.examDate, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}</span></div></div><div className="detail-info-grid"><DetailInfo label="POST / ROLE" value={exam.post}/><DetailInfo label="REGISTRATION NO." value={exam.registration}/><DetailInfo label="SHIFT TIMING" value={exam.shift}/><DetailInfo label="EXAM CENTER" value={exam.center} icon={<MapPin size={14}/>}/><DetailInfo label="ADMIT CARD RELEASE" value={fmt(exam.admitDate)}/><DetailInfo label="APPLICATION DEADLINE" value={fmt(exam.deadline)}/></div><div className="detail-docs"><div className="detail-doc-head"><h3>Your documents</h3><span>PDF Â· Private in MEGA</span></div><DocumentLink file={exam.hallTicket} fallback={`${exam.name}-hall-ticket.pdf`} label="Hall ticket / admit card"/><DocumentLink file={exam.applicationPdf} fallback={`${exam.name}-application.pdf`} label="Submitted application"/></div><div className="detail-footer"><button className="delete-link" onClick={onDelete}><Trash2 size={15}/> Delete exam</button><div><button className="secondary-button" onClick={onClose}>Close</button><button className="primary-button" onClick={onEdit}><Pencil size={15}/> Edit exam</button></div></div></section></div>
}
function DetailInfo({ label, value, icon }) { return <div><span>{label}</span><strong>{icon}{value || 'â€”'}</strong></div> }
function DocumentLink({ file, fallback, label }) { const objectUrl = useObjectUrl(file); const fileUrl = file?.fileUrl || objectUrl; return <div className={`document-link ${file ? '' : 'missing'}`}><span className="doc-file-icon"><FileText size={17}/></span><span className="document-label"><strong>{label}</strong><small>{file ? `${file.name} Â· ${(file.size / 1024 / 1024).toFixed(2)} MB` : 'No PDF uploaded'}</small></span>{file ? <><button title="Preview PDF" onClick={() => window.open(fileUrl, '_blank', 'noopener,noreferrer')}><BookOpen size={16}/> Preview</button><a href={file.downloadUrl || objectUrl} target="_blank" rel="noreferrer" download={file.name || fallback} title={`Download ${label}`}><ArrowDownToLine size={16}/> Download</a></> : <span className="doc-missing">Not added</span>}</div> }

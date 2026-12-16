import { useConfirm } from '../../components/ConfirmContext';
import { Check } from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { paymentsApi } from '../../api/payments';
import { academiesApi } from '../../api/academies';
import { useStudentStore } from '../../stores/studentStore';
import { useAuthStore } from '../../stores/authStore';
import { formatCLP } from '../../utils/format';
import { exportPaymentsExcel, exportPaymentsPDF, paymentMethodLabel } from '../../utils/export';
import { useGuidedTour } from '../../utils/useGuidedTour';
import type { FamilyDue, Payment, PaymentForm, Plan, TransferReview } from '../../types';
import FormInput from '../../components/FormInput';
import FormSelect from '../../components/FormSelect';
import TransferReviews from './TransferReviews';
import PaymentsByProfessor from './PaymentsByProfessor';

const MONTH_NAMES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];

function computeNetExpected(p: Payment): number | null {
  if (p.expectedAmount == null) return null;
  const disc = p.discount ?? 0;
  if (p.discountType === 'PERCENT') return p.expectedAmount * (1 - disc / 100);
  return p.expectedAmount - disc;
}

const ONLINE_METHODS: Record<string, string> = { KHIPU: 'Khipu', MERCADO_PAGO: 'Mercado Pago', TRANSFER: 'Transferencia' };

/** "Mercado Pago · apoderado papa@mail.cl" for online / transfer payments; null for staff-recorded ones. */
function onlinePaymentLabel(p: Payment): string | null {
  const method = p.method ? ONLINE_METHODS[p.method] : undefined;
  if (!method) return null;
  if (!p.paidByEmail) return p.method === 'TRANSFER' ? method : `Pagado en línea · ${method}`;
  return `${method} · ${p.paidByGuardian ? `apoderado ${p.paidByEmail}` : 'el alumno'}`;
}

type MonthStatus = 'paid' | 'partial' | 'review' | 'pending';
type StatusFilter = 'all' | 'pending' | 'review' | 'paid';

/** Removes accents and case so "jose" finds "José". */
function fold(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function parseCLPInput(s: string): number {
  const n = Number(s.replace(/\./g, '').trim());
  return isNaN(n) ? 0 : n;
}

function toCLPDisplay(n: number): string {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

export default function Payments() {
  const confirm = useConfirm();
  const now = new Date();
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());
  const [payments, setPayments] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [abonoTarget, setAbonoTarget] = useState<Payment | null>(null);
  const [abonoInput, setAbonoInput] = useState('');
  const [savingAbono, setSavingAbono] = useState(false);
  const [view, setView] = useState<'month' | 'plan' | 'professor'>('month');
  const [plans, setPlans] = useState<Plan[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState<number | null>(null);
  /** Receipts waiting for review (any month); the selected month's students show "En revisión". */
  const [reviews, setReviews] = useState<TransferReview[]>([]);
  const onReviewsLoaded = useCallback((r: TransferReview[]) => setReviews(r), []);
  /** Month status list: filter (from the summary tiles) and name search. */
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const formRef = useRef<HTMLFormElement>(null);

  // CLP display state for inputs
  const [amountInput, setAmountInput] = useState('0');
  const [discountInput, setDiscountInput] = useState('');

  const { students, fetchStudents } = useStudentStore();
  const { role } = useAuthStore();
  const canEdit = role === 'ADMIN' || role === 'ENCARGADO' || role === 'PROFESOR';

  const [form, setForm] = useState<PaymentForm>({
    studentId: 0,
    amount: 0,
    discount: 0,
    discountType: 'AMOUNT',
    month,
    year,
    notes: '',
  });

  // Family of the student picked in "Registrar pago": what the guardian owes for all their records.
  const [family, setFamily] = useState<FamilyDue | null>(null);
  const [familyPick, setFamilyPick] = useState<Set<number>>(new Set());
  const [savingFamily, setSavingFamily] = useState(false);
  const [familyError, setFamilyError] = useState('');

  useEffect(() => { fetchStudents(); }, [fetchStudents]);
  useEffect(() => {
    setFamily(null);
    setFamilyError('');
    if (!showForm || !form.studentId) return;
    let cancelled = false;
    paymentsApi.family(form.studentId, month, year).then((f) => {
      if (cancelled) return;
      setFamily(f);
      setFamilyPick(new Set(f.members.filter((m) => m.due > 0).map((m) => m.studentId)));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [showForm, form.studentId, month, year]);
  useEffect(() => { loadPayments(); }, [month, year]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    academiesApi.getPlans().then((p) => setPlans(p.filter((x) => x.active)));
  }, []);

  const loadPayments = async () => {
    setLoading(true);
    try {
      const data = await paymentsApi.getByMonth(month, year);
      setPayments(data);
    } finally {
      setLoading(false);
    }
  };

  // ── derived from form state ──────────────────────────────────────────────
  const selectedStudent = students.find(s => s.id === form.studentId);
  const planTotal = selectedStudent?.enrolledPlans?.reduce((sum, p) => sum + (p.price ?? 0), 0) ?? 0;

  function calcNetExpected(discount: number, discountType: 'AMOUNT' | 'PERCENT'): number {
    if (discountType === 'PERCENT') return Math.round(planTotal * (1 - discount / 100));
    return Math.max(0, planTotal - discount);
  }

  const netExpected = calcNetExpected(form.discount ?? 0, form.discountType ?? 'AMOUNT');
  const isFullPayment = planTotal > 0 && form.amount >= netExpected;
  const pendingAmount = Math.max(0, netExpected - form.amount);

  // ── handlers ─────────────────────────────────────────────────────────────
  const handleStudentChange = (studentId: number) => {
    const student = students.find(s => s.id === studentId);
    const total = student?.enrolledPlans?.reduce((sum, p) => sum + (p.price ?? 0), 0) ?? 0;
    // Pre-fill the student's standing discount (editable for this month).
    const disc = Number(student?.monthlyDiscount ?? 0);
    const type = student?.monthlyDiscountType === 'PERCENT' ? 'PERCENT' : 'AMOUNT';
    const net = disc <= 0 ? total : type === 'PERCENT' ? Math.round(total * (1 - disc / 100)) : Math.max(0, total - disc);
    setForm(f => ({ ...f, studentId, amount: net, discount: disc, discountType: type,
      notes: disc > 0 && student?.monthlyDiscountReason ? student.monthlyDiscountReason : f.notes }));
    setAmountInput(toCLPDisplay(net));
    setDiscountInput(disc > 0 ? (type === 'PERCENT' ? String(disc) : toCLPDisplay(disc)) : '');
  };

  const handleDiscountBlur = () => {
    const disc = parseCLPInput(discountInput || '0');
    const newNet = calcNetExpected(disc, form.discountType ?? 'AMOUNT');
    setForm(f => ({ ...f, discount: disc, amount: newNet }));
    if (form.discountType !== 'PERCENT' && disc > 0) setDiscountInput(toCLPDisplay(disc));
    setAmountInput(toCLPDisplay(newNet));
  };

  const handleAmountBlur = () => {
    const val = parseCLPInput(amountInput);
    const capped = netExpected > 0 ? Math.min(val, netExpected) : val;
    setForm(f => ({ ...f, amount: capped }));
    setAmountInput(toCLPDisplay(capped));
  };

  const handleAbonoBlur = () => {
    const val = parseCLPInput(abonoInput);
    const maxAbono = abonoTarget?.remaining ?? Infinity;
    const capped = maxAbono < Infinity ? Math.min(val, maxAbono) : val;
    setAbonoInput(toCLPDisplay(capped));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    await paymentsApi.create({ ...form, month, year });
    setShowForm(false);
    setForm(f => ({ ...f, studentId: 0, amount: 0, discount: 0, notes: '' }));
    setAmountInput('0');
    setDiscountInput('');
    loadPayments();
  };

  const familyTotal = family?.members.filter((m) => familyPick.has(m.studentId)).reduce((sum, m) => sum + Number(m.due), 0) ?? 0;

  const handlePayFamily = async () => {
    if (!family || familyPick.size === 0) return;
    setSavingFamily(true);
    setFamilyError('');
    try {
      await paymentsApi.payFamily(form.studentId, [...familyPick], month, year, form.notes || undefined);
      setShowForm(false);
      setForm(f => ({ ...f, studentId: 0, amount: 0, discount: 0, notes: '' }));
      setAmountInput('0');
      setDiscountInput('');
      loadPayments();
    } catch (err) {
      setFamilyError(err instanceof Error ? err.message : 'No se pudo registrar el pago.');
    } finally {
      setSavingFamily(false);
    }
  };

  const handleAbono = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!abonoTarget || !abonoInput) return;
    setSavingAbono(true);
    try {
      await paymentsApi.abono(abonoTarget.id, parseCLPInput(abonoInput));
      setAbonoTarget(null);
      setAbonoInput('');
      loadPayments();
    } finally {
      setSavingAbono(false);
    }
  };

  const paidStudentIds = new Set(payments.map(p => p.studentId));
  const inReviewIds = new Set(reviews.flatMap((r) => r.items)
    .filter((it) => it.month === month && it.year === year).map((it) => it.studentId));
  const unpaidStudents = students.filter(s => !paidStudentIds.has(s.id));

  // ── Month overview: who paid, who owes, who sent a receipt ──
  // Inactive students only count if they paid this month (otherwise they'd show as "Pendiente" forever).
  const monthStudents = students.filter((s) => s.active || paidStudentIds.has(s.id));
  const statusOf = (studentId: number): MonthStatus => {
    const p = payments.find((x) => x.studentId === studentId);
    if (p) return (p.remaining ?? 0) > 0 ? 'partial' : 'paid';
    return inReviewIds.has(studentId) ? 'review' : 'pending';
  };
  const counts = { paid: 0, partial: 0, review: 0, pending: 0 };
  monthStudents.forEach((s) => { counts[statusOf(s.id)]++; });
  const collected = payments.reduce((sum, p) => sum + Number(p.amount), 0);
  const owed = payments.reduce((sum, p) => sum + Math.max(0, p.remaining ?? 0), 0);
  const byMethod = new Map<string, number>();
  payments.forEach((p) => byMethod.set(paymentMethodLabel(p), (byMethod.get(paymentMethodLabel(p)) ?? 0) + Number(p.amount)));
  const matchesFilter = (st: MonthStatus) =>
    statusFilter === 'all' || (statusFilter === 'pending' ? st === 'pending' || st === 'partial' : st === statusFilter);
  const query = fold(search.trim());
  const shownStudents = monthStudents.filter((s) => matchesFilter(statusOf(s.id)) && (!query || fold(s.name).includes(query)));

  /** Opens "Registrar pago" already filled in for this student (tapping a pending student). */
  const registerFor = (studentId: number) => {
    setShowForm(true);
    handleStudentChange(studentId);
    window.setTimeout(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };

  // Vista por plan
  const selectedPlan = plans.find((p) => p.id === selectedPlanId) ?? null;
  const planStudents = selectedPlanId
    ? students.filter((s) => s.enrolledPlans?.some((ep) => ep.id === selectedPlanId))
    : [];
  const plansByDiscipline = plans.reduce<Record<string, Plan[]>>((acc, p) => {
    const key = p.disciplineName ?? 'Sin disciplina';
    if (!acc[key]) acc[key] = [];
    acc[key].push(p);
    return acc;
  }, {});

  const startTour = useGuidedTour({
    storageKey: 'jjp_payments_tour',
    welcomeTitle: 'Pagos',
    welcomeBody: '<p>Aquí registras y revisas los pagos de tus alumnos. Te muestro las opciones.</p>',
    loading,
    buildSteps: () => [
      {
        element: '[data-tour="vista-pagos"]',
        popover: { title: 'Vista y período', description: 'Cambia entre ver los pagos por mes, por plan o por profesor (alumnos de cada plan según quién dicta sus clases), y elige el mes y año.', side: 'bottom', align: 'start' },
      },
      ...(canEdit
        ? [{
            element: '[data-tour="registrar-pago"]',
            popover: { title: 'Registrar pago', description: 'Registra el pago o abono de un alumno para el período seleccionado.', side: 'bottom' as const, align: 'end' as const },
          }]
        : []),
      ...(payments.length > 0
        ? [{
            element: '[data-tour="export-pagos"]',
            popover: { title: 'Exportar', description: 'Descarga los pagos del mes en Excel o PDF.', side: 'bottom' as const, align: 'end' as const },
          }]
        : []),
    ],
  });

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <h1 className="text-2xl font-bold">Pagos</h1>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            onClick={startTour}
            title="Ayuda"
            aria-label="Ayuda"
            className="w-9 h-9 flex items-center justify-center rounded-lg border border-gray-300 text-gray-500 hover:text-gray-700 hover:border-gray-400 text-sm font-bold transition-colors"
          >
            ?
          </button>
          {payments.length > 0 && view === 'month' && (
            <>
              <button
                data-tour="export-pagos"
                onClick={() => exportPaymentsExcel(payments, month, year)}
                title="Exportar a Excel"
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-green-600 text-green-600 hover:bg-green-50 text-sm font-medium transition-colors"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 17v-6m0 0l-3 3m3-3l3 3M3 7h18M5 7V5a2 2 0 012-2h10a2 2 0 012 2v2" />
                </svg>
                <span className="hidden sm:inline">Excel</span>
              </button>
              <button
                onClick={() => exportPaymentsPDF(payments, month, year)}
                title="Exportar a PDF"
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-500 text-red-500 hover:bg-red-50 text-sm font-medium transition-colors"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 17v-6m0 0l-3 3m3-3l3 3M3 7h18M5 7V5a2 2 0 012-2h10a2 2 0 012 2v2" />
                </svg>
                <span className="hidden sm:inline">PDF</span>
              </button>
            </>
          )}
          {canEdit && view === 'month' && (
            <button
              data-tour="registrar-pago"
              onClick={() => setShowForm(!showForm)}
              className="bg-primary-600 hover:bg-primary-700 text-white px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors"
            >
              + Registrar pago
            </button>
          )}
        </div>
      </div>

      {canEdit && <TransferReviews onChanged={loadPayments} onLoaded={onReviewsLoaded} />}

      {/* View toggle + Month/Year selector */}
      <div className="flex flex-wrap items-center gap-3 mb-6" data-tour="vista-pagos">
        <div className="flex gap-1 bg-gray-100 p-1 rounded-lg">
          <button
            onClick={() => setView('month')}
            className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${view === 'month' ? 'bg-white shadow-sm text-gray-800' : 'text-gray-500 hover:text-gray-700'}`}
          >
            Por mes
          </button>
          <button
            onClick={() => setView('plan')}
            className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${view === 'plan' ? 'bg-white shadow-sm text-gray-800' : 'text-gray-500 hover:text-gray-700'}`}
          >
            Por plan
          </button>
          <button
            onClick={() => setView('professor')}
            className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${view === 'professor' ? 'bg-white shadow-sm text-gray-800' : 'text-gray-500 hover:text-gray-700'}`}
          >
            Por profesor
          </button>
        </div>

        <FormSelect
          value={month}
          onChange={(e) => setMonth(Number(e.target.value))}
          style={{ width: 'auto' }}
        >
          {MONTH_NAMES.map((name, i) => (
            <option key={i} value={i + 1}>{name}</option>
          ))}
        </FormSelect>
        <FormInput
          type="number"
          value={year}
          onChange={(e) => setYear(Number(e.target.value))}
          className="w-24"
        />
      </div>

      {/* Payment form and abono modal: shared by every view (tapping a student in "Por plan" / "Por profesor"). */}
      {/* Payment form */}
      {canEdit && showForm && (
        <form ref={formRef} onSubmit={handleCreate} className="bg-gray-900 border border-gray-800 rounded-xl p-6 mb-6 space-y-5">
          <h2 className="font-bold text-white">Nuevo pago — {MONTH_NAMES[month - 1]} {year}</h2>

          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">Alumno</label>
            <FormSelect
              value={form.studentId}
              onChange={(e) => handleStudentChange(Number(e.target.value))}
              required
            >
              <option value={0}>Seleccionar...</option>
              {unpaidStudents.map(s => (
                <option key={s.id} value={s.id}>{s.name}{inReviewIds.has(s.id) ? ' (comprobante en revisión)' : ''}</option>
              ))}
            </FormSelect>
          </div>

          {/* Family: the guardian's balance for all their records */}
          {family && family.members.length >= 2 && (
            <div className="bg-gray-50 rounded-lg p-4">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
                Grupo familiar{family.guardianName ? ` · Apoderado: ${family.guardianName}` : ''}
              </p>
              <ul className="mt-3 space-y-2">
                {family.members.map((m) => {
                  const payable = m.due > 0;
                  return (
                    <li key={m.studentId} className="flex items-center gap-3 text-sm">
                      <input type="checkbox" className="flex-shrink-0" disabled={!payable}
                             checked={payable && familyPick.has(m.studentId)}
                             aria-label={`Incluir a ${m.name}`}
                             onChange={() => setFamilyPick((prev) => {
                               const next = new Set(prev);
                               if (next.has(m.studentId)) next.delete(m.studentId); else next.add(m.studentId);
                               return next;
                             })} />
                      <span className={`flex-1 min-w-0 truncate ${payable ? 'text-gray-700' : 'text-gray-400'}`}>
                        {m.name}{m.studentId === form.studentId ? ' (seleccionado)' : ''}
                      </span>
                      {m.status === 'PENDING' && (
                        <span className="text-right">
                          <span className="font-medium text-gray-800">{formatCLP(Number(m.due))}</span>
                          {m.planTotal != null && Number(m.planTotal) > Number(m.due) && (
                            <span className="block text-xs text-orange-500">
                              antes {formatCLP(Number(m.planTotal))}{m.discountReason ? ` · ${m.discountReason}` : ''}
                            </span>
                          )}
                        </span>
                      )}
                      {m.status === 'PARTIAL' && (
                        <span className="text-right">
                          <span className="font-medium text-gray-800">{formatCLP(Number(m.due))}</span>
                          <span className="block text-xs text-orange-500">abonó {formatCLP(Number(m.paid))}</span>
                        </span>
                      )}
                      {m.status === 'PAID' && <span className="text-xs font-medium text-green-600">Pagado</span>}
                      {m.status === 'IN_REVIEW' && <span className="text-xs font-medium text-blue-600">Comprobante en revisión</span>}
                      {m.status === 'NO_FEE' && <span className="text-xs text-gray-400">Sin plan con precio</span>}
                    </li>
                  );
                })}
              </ul>
              <div className="border-t border-gray-200 mt-3 pt-2 flex justify-between text-sm font-bold">
                <span className="text-gray-700">Total a pagar{familyPick.size > 0 ? ` (${familyPick.size})` : ''}</span>
                <span className="text-gray-900">{formatCLP(familyTotal)}</span>
              </div>
              {family.totalDue > 0 ? (
                <>
                  <button type="button" onClick={handlePayFamily} disabled={savingFamily || familyPick.size === 0}
                          className="mt-3 w-full bg-green-600 hover:bg-green-700 text-white px-4 py-2.5 rounded-lg text-sm font-medium disabled:opacity-50">
                    {savingFamily ? 'Registrando…' : `Registrar pago de ${familyPick.size === 1 ? '1 alumno' : `${familyPick.size} alumnos`} · ${formatCLP(familyTotal)}`}
                  </button>
                  <p className="text-xs text-gray-500 mt-2">
                    Registra el saldo completo de cada uno. Para un abono parcial, usa el formulario de abajo (solo el alumno seleccionado).
                  </p>
                </>
              ) : (
                <p className="text-xs text-green-600 mt-2 font-medium">La familia no tiene saldo pendiente este mes.</p>
              )}
              {familyError && <p className="text-sm text-red-600 mt-2">{familyError}</p>}
            </div>
          )}

          {/* Plan breakdown */}
          {selectedStudent && (selectedStudent.enrolledPlans?.length ?? 0) > 0 && (
            <div className="bg-gray-50 rounded-lg p-4">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">Planes inscritos</p>
              <div className="space-y-2">
                {selectedStudent.enrolledPlans!.map(p => (
                  <div key={p.id} className="flex justify-between text-sm">
                    <span className="text-gray-700">{p.name}</span>
                    <span className="font-medium text-gray-800">{p.price != null ? formatCLP(p.price) : '—'}</span>
                  </div>
                ))}
                <div className="border-t border-gray-200 pt-2 flex justify-between text-sm font-semibold">
                  <span className="text-gray-700">Total planes</span>
                  <span className="text-gray-900">{formatCLP(planTotal)}</span>
                </div>
                {(form.discount ?? 0) > 0 && (
                  <>
                    <div className="flex justify-between text-sm text-orange-500">
                      <span>
                        Descuento{form.discountType === 'PERCENT' ? ` (${form.discount}%)` : ''}
                      </span>
                      <span className="font-medium">
                        -{form.discountType === 'PERCENT'
                          ? formatCLP(planTotal - netExpected)
                          : formatCLP(form.discount ?? 0)}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm font-bold text-orange-600 border-t border-orange-100 pt-2">
                      <span>Neto a pagar</span>
                      <span>{formatCLP(netExpected)}</span>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Discount + Net expected */}
          {selectedStudent && (
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">Descuento</label>
              <div className="flex gap-2 items-center">
                <div className="relative flex-1 min-w-0">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm pointer-events-none">
                    {form.discountType === 'PERCENT' ? '' : '$'}
                  </span>
                  <FormInput
                    type="text"
                    inputMode="numeric"
                    value={discountInput}
                    onChange={(e) => setDiscountInput(e.target.value.replace(/[^0-9.]/g, ''))}
                    onBlur={handleDiscountBlur}
                    placeholder="0"
                    className={form.discountType === 'PERCENT' ? '' : 'pl-6'}
                  />
                </div>
                <div className="w-36 flex-shrink-0">
                  <FormSelect
                    value={form.discountType}
                    onChange={(e) => {
                      setForm(f => ({ ...f, discountType: e.target.value as 'AMOUNT' | 'PERCENT', discount: 0 }));
                      setDiscountInput('');
                    }}
                  >
                    <option value="AMOUNT">$ pesos</option>
                    <option value="PERCENT">% porcentaje</option>
                  </FormSelect>
                </div>
              </div>
              {(form.discount ?? 0) > 0 && (
                <p className="text-sm text-primary-400 mt-1.5 font-medium">
                  Neto a pagar: {formatCLP(netExpected)}
                </p>
              )}
            </div>
          )}

          {selectedStudent && (
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">Monto pagado</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm pointer-events-none">$</span>
                <FormInput
                  type="text"
                  inputMode="numeric"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value.replace(/[^0-9.]/g, ''))}
                  onBlur={handleAmountBlur}
                  required
                  className="pl-6"
                />
              </div>
              {/* Status indicator */}
              {planTotal > 0 && (
                <div className={`mt-2 flex items-center gap-2 text-sm font-medium ${isFullPayment ? 'text-green-600' : 'text-orange-500'}`}>
                  {isFullPayment ? (
                    <>
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                      Pago completo
                    </>
                  ) : (
                    <>
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4m0 4h.01" />
                      </svg>
                      Abono — queda pendiente {formatCLP(pendingAmount)}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">Notas</label>
            <FormInput
              type="text"
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
            />
          </div>

          <div className="flex gap-3 pt-2 border-t border-gray-800">
            <button type="submit" className="bg-primary-600 hover:bg-primary-700 text-white px-4 py-2.5 rounded-lg text-sm font-medium">
              Guardar pago
            </button>
            <button type="button" onClick={() => setShowForm(false)} className="border border-gray-700 text-gray-400 hover:bg-gray-800 hover:text-white px-4 py-2.5 rounded-lg text-sm transition-colors">
              Cancelar
            </button>
          </div>
        </form>
      )}

      {/* Abono modal */}
      {abonoTarget && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <form onSubmit={handleAbono} className="bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl shadow-black/60 p-6 w-full max-w-sm space-y-4">
            <h2 className="font-bold text-white">Registrar abono</h2>
            <div className="bg-gray-800 rounded-lg p-3 space-y-1 text-sm">
              <div className="flex justify-between">
                <span className="text-gray-500">Alumno</span>
                <span className="font-medium">{abonoTarget.studentName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Período</span>
                <span>{MONTH_NAMES[abonoTarget.month - 1]} {abonoTarget.year}</span>
              </div>
              {abonoTarget.expectedAmount != null && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Total esperado</span>
                  <span>{formatCLP(computeNetExpected(abonoTarget) ?? abonoTarget.expectedAmount)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-gray-500">Ya pagado</span>
                <span className="text-green-600 font-medium">{formatCLP(Number(abonoTarget.amount))}</span>
              </div>
              {abonoTarget.remaining != null && abonoTarget.remaining > 0 && (
                <div className="flex justify-between border-t border-gray-700 pt-1 mt-1">
                  <span className="font-semibold text-orange-400">Pendiente</span>
                  <span className="font-semibold text-orange-400">{formatCLP(abonoTarget.remaining)}</span>
                </div>
              )}
            </div>
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">Monto del abono</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm pointer-events-none">$</span>
                <FormInput
                  type="text"
                  inputMode="numeric"
                  value={abonoInput}
                  onChange={(e) => setAbonoInput(e.target.value.replace(/[^0-9.]/g, ''))}
                  onBlur={handleAbonoBlur}
                  required
                  autoFocus
                  placeholder="0"
                  className="pl-6"
                />
              </div>
              {abonoTarget.remaining != null && abonoTarget.remaining > 0 && (
                <p className="text-xs text-gray-500 mt-1">Máximo: {formatCLP(abonoTarget.remaining)}</p>
              )}
            </div>
            <div className="flex gap-3">
              <button
                type="submit"
                disabled={savingAbono}
                className="flex-1 bg-primary-600 hover:bg-primary-700 text-white px-4 py-2 rounded-lg text-sm font-medium disabled:opacity-50"
              >
                {savingAbono ? 'Guardando...' : 'Registrar abono'}
              </button>
              <button
                type="button"
                onClick={() => { setAbonoTarget(null); setAbonoInput(''); }}
                className="border border-gray-700 text-gray-400 hover:bg-gray-800 hover:text-white px-4 py-2.5 rounded-lg text-sm transition-colors"
              >
                Cancelar
              </button>
            </div>
          </form>
        </div>
      )}

      {view === 'professor' && (
        <PaymentsByProfessor
          month={month}
          year={year}
          plans={plans}
          students={monthStudents}
          payments={payments}
          statusOf={statusOf}
          canEdit={canEdit}
          onRegister={registerFor}
          onAbono={setAbonoTarget}
        />
      )}

      {/* ── Vista por plan ─────────────────────────────────────────────────── */}
      {view === 'plan' && (
        <div className="space-y-5">
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-5">
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">Seleccionar plan</label>
            <FormSelect
              value={selectedPlanId ?? ''}
              onChange={(e) => setSelectedPlanId(e.target.value ? Number(e.target.value) : null)}
              className="max-w-sm"
            >
              <option value="">Seleccionar plan…</option>
              {Object.entries(plansByDiscipline).map(([discipline, dPlans]) => (
                <optgroup key={discipline} label={discipline}>
                  {dPlans.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </optgroup>
              ))}
            </FormSelect>
          </div>

          {selectedPlan && (
            <div className="bg-white rounded-xl shadow-sm p-5">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h2 className="font-semibold text-gray-800">{selectedPlan.name}</h2>
                  <p className="text-sm text-gray-500 mt-0.5">
                    {MONTH_NAMES[month - 1]} {year} — {planStudents.length} alumno{planStudents.length !== 1 ? 's' : ''} matriculado{planStudents.length !== 1 ? 's' : ''}
                  </p>
                </div>
                <div className="flex gap-3 text-xs font-medium">
                  <span className="flex items-center gap-1.5 text-green-600">
                    <span className="w-2 h-2 rounded-full bg-green-500 inline-block" />
                    Pagado: {planStudents.filter(s => { const p = payments.find(x => x.studentId === s.id); return p && (p.remaining ?? 0) === 0; }).length}
                  </span>
                  <span className="flex items-center gap-1.5 text-orange-500">
                    <span className="w-2 h-2 rounded-full bg-orange-400 inline-block" />
                    Abono: {planStudents.filter(s => { const p = payments.find(x => x.studentId === s.id); return p && (p.remaining ?? 0) > 0; }).length}
                  </span>
                  <span className="flex items-center gap-1.5 text-red-500">
                    <span className="w-2 h-2 rounded-full bg-red-500 inline-block" />
                    Pendiente: {planStudents.filter(s => !payments.find(x => x.studentId === s.id) && !inReviewIds.has(s.id)).length}
                  </span>
                </div>
              </div>

              {planStudents.length === 0 ? (
                <p className="text-sm text-gray-400 py-4 text-center">Ningún alumno matriculado en este plan.</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {planStudents.map((student) => {
                    const payment = payments.find((p) => p.studentId === student.id);
                    const remaining = payment?.remaining ?? null;
                    const isPartial = remaining != null && remaining > 0;
                    const isPaid = !!payment && !isPartial;

                    let statusColor = 'border-red-200 bg-red-50';
                    let dotColor = 'bg-red-500';
                    if (isPaid) { statusColor = 'border-green-200 bg-green-50'; dotColor = 'bg-green-500'; }
                    else if (isPartial) { statusColor = 'border-orange-200 bg-orange-50'; dotColor = 'bg-orange-400'; }
                    else if (inReviewIds.has(student.id)) { statusColor = 'border-blue-200 bg-blue-50'; dotColor = 'bg-blue-500'; }

                    return (
                      <div key={student.id} className={`flex items-center gap-3 p-3 rounded-lg border ${statusColor}`}>
                        <div className={`w-3 h-3 rounded-full flex-shrink-0 ${dotColor}`} />
                        <span className="text-sm font-medium truncate">{student.name}</span>
                        <div className="ml-auto text-right flex-shrink-0">
                          {payment ? (
                            <>
                              <div className={`text-xs font-semibold ${isPaid ? 'text-green-600' : 'text-orange-600'}`}>
                                {formatCLP(Number(payment.amount))}
                                {payment.expectedAmount != null && ` / ${formatCLP(payment.expectedAmount)}`}
                              </div>
                              {isPartial && canEdit && (
                                <button
                                  onClick={() => setAbonoTarget(payment)}
                                  className="text-xs text-primary-600 hover:underline mt-0.5"
                                >
                                  + Abonar
                                </button>
                              )}
                            </>
                          ) : inReviewIds.has(student.id) ? (
                            <span className="text-xs font-medium text-blue-600">En revisión</span>
                          ) : (
                            <span className="text-xs font-medium text-red-600">Pendiente</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {view === 'month' && (<>


      {/* Month summary: money in, and who is where. Tiles double as filters for the list below. */}
      <div className="bg-white rounded-xl shadow-sm p-5 mb-4">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">Recaudado {MONTH_NAMES[month - 1]} {year}</p>
            <p className="text-2xl font-bold text-gray-900">{formatCLP(collected)}</p>
          </div>
          {owed > 0 && (
            <p className="text-sm text-orange-600">Saldos por cobrar: <span className="font-semibold">{formatCLP(owed)}</span></p>
          )}
        </div>
        {byMethod.size > 0 && (
          <p className="mt-1 text-xs text-gray-500">
            {[...byMethod].map(([m, total]) => `${m} ${formatCLP(total)}`).join(' · ')}
          </p>
        )}
        <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-2">
          {([
            ['all', 'Todos', monthStudents.length, 'text-gray-900', 'border-gray-400 bg-gray-50'],
            ['paid', 'Pagados', counts.paid, 'text-green-700', 'border-green-400 bg-green-50'],
            ['pending', 'Pendientes', counts.pending + counts.partial, 'text-red-600', 'border-red-400 bg-red-50'],
            ['review', 'En revisión', counts.review, 'text-blue-700', 'border-blue-400 bg-blue-50'],
          ] as [StatusFilter, string, number, string, string][]).map(([key, label, n, text, activeCls]) => (
            <button
              key={key}
              type="button"
              onClick={() => setStatusFilter(key)}
              aria-pressed={statusFilter === key}
              className={`rounded-lg border px-3 py-2 text-left transition-colors ${statusFilter === key ? activeCls : 'border-gray-200 hover:bg-gray-50'}`}
            >
              <span className={`block text-xl font-bold ${text}`}>{n}</span>
              <span className="block text-xs text-gray-500">
                {label}{key === 'pending' && counts.partial > 0 ? ` (${counts.partial} con saldo)` : ''}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Payment status overview */}
      <div className="bg-white rounded-xl shadow-sm p-6 mb-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h2 className="font-semibold">Estado — {MONTH_NAMES[month - 1]} {year}</h2>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar alumno…"
            aria-label="Buscar alumno"
            className="w-full sm:w-64 rounded-lg border border-gray-300 px-3 py-2 text-sm outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20"
          />
        </div>
        {canEdit && (statusFilter === 'all' || statusFilter === 'pending') && counts.pending > 0 && (
          <p className="-mt-2 mb-3 text-xs text-gray-500">Toca a un alumno pendiente para registrarle el pago.</p>
        )}
        {shownStudents.length === 0 && (
          <p className="py-6 text-center text-sm text-gray-400">
            {query ? 'Ningún alumno coincide con la búsqueda.' : 'No hay alumnos en este estado.'}
          </p>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {shownStudents.map((student) => {
            const payment = payments.find(p => p.studentId === student.id);
            const netExpected = payment ? computeNetExpected(payment) : null;
            const gross = payment?.expectedAmount ?? null;
            const remaining = payment?.remaining ?? null;
            const isPartial = remaining != null && remaining > 0;
            const isPaid = !!payment && !isPartial;
            const isExento = isPaid && netExpected === 0 && gross != null && gross > 0;

            let statusColor = 'border-red-200 bg-red-50';
            let dotColor = 'bg-red-500';
            if (isPaid) { statusColor = 'border-green-200 bg-green-50'; dotColor = 'bg-green-500'; }
            else if (isPartial) { statusColor = 'border-orange-200 bg-orange-50'; dotColor = 'bg-orange-400'; }
            else if (inReviewIds.has(student.id)) { statusColor = 'border-blue-200 bg-blue-50'; dotColor = 'bg-blue-500'; }

            const inReview = !payment && inReviewIds.has(student.id);
            // Pending: tap to record the payment. In review: tap to jump to the receipt at the top.
            const action = !canEdit || payment ? undefined
              : inReview ? () => document.getElementById('transferencias-por-revisar')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              : () => registerFor(student.id);
            const Card = action ? 'button' : 'div';

            return (
              <Card
                key={student.id}
                {...(action ? { type: 'button' as const, onClick: action } : {})}
                className={`flex items-center gap-3 p-3 rounded-lg border text-left ${statusColor} ${action ? 'w-full transition-shadow hover:shadow-md active:opacity-80' : ''}`}
              >
                <div className={`w-3 h-3 rounded-full flex-shrink-0 ${dotColor}`} />
                <span className="text-sm font-medium truncate">{student.name}</span>
                <div className="ml-auto text-right flex-shrink-0">
                  {payment ? (
                    <>
                      <div className={`text-xs font-semibold ${isPaid ? 'text-green-600' : 'text-orange-600'}`}>
                        {isExento ? 'Exento' : (
                          <>
                            {formatCLP(Number(payment.amount))}
                            {gross != null && ` / ${formatCLP(gross)}`}
                          </>
                        )}
                      </div>
                      {isPartial && canEdit && (
                        <button
                          onClick={() => setAbonoTarget(payment)}
                          className="text-xs text-primary-600 hover:underline mt-0.5"
                        >
                          + Abonar
                        </button>
                      )}
                    </>
                  ) : inReviewIds.has(student.id) ? (
                    <span className="text-xs font-medium text-blue-600">En revisión</span>
                  ) : (
                    <span className="text-xs font-medium text-red-600">{canEdit ? 'Registrar pago' : 'Pendiente'}</span>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      </div>

      {/* Payments table */}
      {loading ? (
        <p className="text-gray-400">Cargando...</p>
      ) : payments.length > 0 && (
        <>
        {/* Movil: una tarjeta por pago (la tabla de 8 columnas obliga a hacer scroll lateral) */}
        <div className="md:hidden space-y-3">
          {payments.map((p) => {
            const remaining = p.remaining ?? 0;
            const discountLabel = p.discount && Number(p.discount) > 0
              ? p.discountType === 'PERCENT' ? `${p.discount}%` : formatCLP(Number(p.discount))
              : null;
            const canDelete = role === 'ADMIN' || role === 'ENCARGADO' || role === 'PROFESOR';
            return (
              <div key={p.id} className="bg-white rounded-xl shadow-sm p-4">
                <div className="flex items-start justify-between gap-3">
                  <p className="font-semibold text-gray-900 min-w-0 break-words">{p.studentName}</p>
                  {remaining > 0
                    ? <span className="flex-shrink-0 rounded-full bg-orange-100 px-2.5 py-1 text-xs font-semibold text-orange-700">Pendiente {formatCLP(remaining)}</span>
                    : <span className="flex-shrink-0 inline-flex items-center gap-1 rounded-full bg-green-100 px-2.5 py-1 text-xs font-semibold text-green-700"><Check weight="bold" size="1em" />Completo</span>}
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <div><dt className="text-xs text-gray-400">Pagado</dt><dd className="font-semibold">{formatCLP(Number(p.amount))}</dd></div>
                  <div><dt className="text-xs text-gray-400">Esperado</dt><dd className="text-gray-600">{p.expectedAmount != null ? formatCLP(p.expectedAmount) : '—'}</dd></div>
                  {discountLabel && <div><dt className="text-xs text-gray-400">Descuento</dt><dd className="text-gray-600">{discountLabel}</dd></div>}
                  <div><dt className="text-xs text-gray-400">Fecha</dt><dd className="text-gray-600">{p.paidAt?.slice(0, 10) || '—'}</dd></div>
                </dl>
                {onlinePaymentLabel(p) && <p className="mt-2 text-xs text-primary-600 break-words">{onlinePaymentLabel(p)}</p>}
                {p.proofUrl && <a href={p.proofUrl} target="_blank" rel="noreferrer" className="mt-1 inline-block text-xs text-primary-600 underline">Ver comprobante</a>}
                {p.notes && <p className="mt-2 text-xs text-gray-500 break-words">{p.notes}</p>}
                {canEdit && (remaining > 0 || canDelete) && (
                  <div className="mt-3 flex gap-2">
                    {remaining > 0 && (
                      <button
                        onClick={() => setAbonoTarget(p)}
                        className="flex-1 min-h-[44px] rounded-lg bg-primary-600 text-sm font-semibold text-white active:bg-primary-700"
                      >
                        + Abonar
                      </button>
                    )}
                    {canDelete && (
                      <button
                        onClick={async () => {
                          if (!(await confirm({ title: 'Eliminar pago', message: `¿Eliminar el pago de ${p.studentName}?`, confirmLabel: 'Eliminar', danger: true }))) return;
                          await paymentsApi.delete(p.id);
                          loadPayments();
                        }}
                        className="flex-1 min-h-[44px] rounded-lg border border-red-200 text-sm font-semibold text-red-600 active:bg-red-50"
                      >
                        Eliminar
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="hidden md:block bg-white rounded-xl shadow-sm overflow-hidden">
          <table className="min-w-full divide-y divide-gray-200">
            <thead className="bg-gray-50">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Alumno</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Esperado</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Descuento</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Pagado</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Estado</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Fecha</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Notas</th>
                {canEdit && <th className="px-6 py-3" />}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {payments.map((p) => {
                const remaining = p.remaining ?? 0;
                const discountLabel = p.discount && Number(p.discount) > 0
                  ? p.discountType === 'PERCENT'
                    ? `${p.discount}%`
                    : formatCLP(Number(p.discount))
                  : '—';
                return (
                  <tr key={p.id}>
                    <td className="px-6 py-4 text-sm font-medium">{p.studentName}</td>
                    <td className="px-6 py-4 text-sm text-gray-600">{p.expectedAmount != null ? formatCLP(p.expectedAmount) : '—'}</td>
                    <td className="px-6 py-4 text-sm text-gray-500">{discountLabel}</td>
                    <td className="px-6 py-4 text-sm font-semibold">{formatCLP(Number(p.amount))}</td>
                    <td className="px-6 py-4 text-sm">
                      {remaining > 0
                        ? <span className="text-orange-600 font-medium">Pendiente {formatCLP(remaining)}</span>
                        : <span className="text-green-600 font-medium inline-flex items-center gap-1"><Check weight="bold" size="1em" />Completo</span>}
                    </td>
                    <td className="px-6 py-4 text-sm text-gray-500">
                      {p.paidAt?.slice(0, 10)}
                      {onlinePaymentLabel(p) && <p className="text-xs text-primary-600">{onlinePaymentLabel(p)}</p>}
                      {p.proofUrl && <a href={p.proofUrl} target="_blank" rel="noreferrer" className="text-xs text-primary-600 underline">Ver comprobante</a>}
                    </td>
                    <td className="px-6 py-4 text-sm text-gray-500">{p.notes || '—'}</td>
                    {canEdit && (
                      <td className="px-6 py-4">
                        <div className="flex flex-col gap-1">
                          {remaining > 0 && (
                            <button
                              onClick={() => setAbonoTarget(p)}
                              className="text-xs text-primary-600 hover:underline font-medium whitespace-nowrap"
                            >
                              + Abonar
                            </button>
                          )}
                          {role === 'ADMIN' || role === 'ENCARGADO' || role === 'PROFESOR' ? (
                            <button
                              onClick={async () => {
                                if (!(await confirm({ title: 'Eliminar pago', message: `¿Eliminar el pago de ${p.studentName}?`, confirmLabel: 'Eliminar', danger: true }))) return;
                                await paymentsApi.delete(p.id);
                                loadPayments();
                              }}
                              className="text-xs text-red-500 hover:underline font-medium whitespace-nowrap"
                            >
                              Eliminar
                            </button>
                          ) : null}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      )}
      </>)}
    </div>
  );
}

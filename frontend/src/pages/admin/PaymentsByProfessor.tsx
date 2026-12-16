import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CaretRight } from '@phosphor-icons/react';
import { academiesApi } from '../../api/academies';
import { formatCLP } from '../../utils/format';
import { exportByProfessorExcel, exportByProfessorPDF, type ProfessorReportSection } from '../../utils/export';
import type { Payment, Plan, Schedule, Student } from '../../types';
import FormSelect from '../../components/FormSelect';

const MONTH_NAMES = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
const DAYS = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
const DAY_SHORT: Record<string, string> = {
  Lunes: 'Lun', Martes: 'Mar', Miércoles: 'Mié', Jueves: 'Jue', Viernes: 'Vie', Sábado: 'Sáb', Domingo: 'Dom',
};
const NO_PROF = 'none';

export type StudentMonthStatus = 'paid' | 'partial' | 'review' | 'pending';
const STATUS_LABEL: Record<StudentMonthStatus, string> = {
  paid: 'Pagado', partial: 'Abono', review: 'En revisión', pending: 'Pendiente',
};

interface PlanRow {
  plan: Plan;
  /** Classes of this plan taught by this professor (empty when the plan has no classes at all). */
  classes: Schedule[];
  /** Other professors teaching classes of the same plan, with their days. */
  sharedWith: { name: string; days: string[] }[];
  students: Student[];
}

interface ProfessorGroup {
  key: string;
  name: string;
  plans: PlanRow[];
}

const byDayAndTime = (a: Schedule, b: Schedule) =>
  DAYS.indexOf(a.dayOfWeek) - DAYS.indexOf(b.dayOfWeek) || a.startTime.localeCompare(b.startTime);

const classLabel = (s: Schedule) => `${DAY_SHORT[s.dayOfWeek] ?? s.dayOfWeek} ${s.startTime.slice(0, 5)}–${s.endTime.slice(0, 5)}`;

interface Props {
  month: number;
  year: number;
  plans: Plan[];
  /** Students that count for the month (active, or inactive but paid this month). */
  students: Student[];
  payments: Payment[];
  statusOf: (studentId: number) => StudentMonthStatus;
  canEdit: boolean;
  /** Opens "Registrar pago" filled in for the student (also offers paying the whole family). */
  onRegister: (studentId: number) => void;
  /** Opens the abono modal for a partial payment. */
  onAbono: (payment: Payment) => void;
}

type EnrolledPlan = NonNullable<Student['enrolledPlans']>[number];

/**
 * Splits a whole-peso amount over the student's plans in proportion to their prices (evenly when none has
 * a price). The rounding remainder goes to the last plan, so the parts add up exactly to the amount.
 */
function allocate(amount: number, enrolled: EnrolledPlan[]): Map<number, number> {
  const out = new Map<number, number>();
  if (enrolled.length === 0) return out;
  const totalPrice = enrolled.reduce((sum, ep) => sum + (ep.price ?? 0), 0);
  let assigned = 0;
  enrolled.forEach((ep, i) => {
    const weight = totalPrice > 0 ? (ep.price ?? 0) / totalPrice : 1 / enrolled.length;
    const share = i === enrolled.length - 1 ? amount - assigned : Math.round(amount * weight);
    out.set(ep.id, share);
    assigned += share;
  });
  return out;
}

const normRut = (r?: string | null) => (r ?? '').replace(/[^0-9kK]/g, '').toUpperCase();

const GROUPS: { status: StudentMonthStatus; title: string; color: string }[] = [
  { status: 'paid', title: 'Pagados', color: 'text-green-700' },
  { status: 'partial', title: 'Abono', color: 'text-orange-600' },
  { status: 'review', title: 'Comprobante en revisión', color: 'text-blue-600' },
  { status: 'pending', title: 'Pendientes', color: 'text-red-600' },
];

/**
 * Students per professor: each plan goes to the professor(s) who teach its classes. A class's professor is
 * the one set on the schedule, or the plan's professor in charge when the schedule has none (same rule as
 * the public page and attendance). A plan whose classes are split between professors shows under each of
 * them, with the days each one teaches. Plans with no classes go to their professor in charge.
 */
const PERCENT_KEY = 'jj.professorPercents';

export default function PaymentsByProfessor({ month, year, plans, students, payments, statusOf, canEdit, onRegister, onAbono }: Props) {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<string>('all');
  const [openPlans, setOpenPlans] = useState<Set<string>>(new Set());
  // Percentage typed per professor to compute their share of what was collected.
  // A calculator only: kept in this browser so it isn't retyped, never sent or paid out.
  const [percents, setPercents] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem(PERCENT_KEY) || '{}'); } catch { return {}; }
  });
  const setPercent = (key: string, value: string) => {
    const clean = value.replace(/[^0-9]/g, '').slice(0, 3);
    setPercents((prev) => {
      const next = { ...prev, [key]: clean };
      try { localStorage.setItem(PERCENT_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
      return next;
    });
  };

  useEffect(() => {
    academiesApi.getSchedules().then(setSchedules).catch(() => setSchedules([])).finally(() => setLoaded(true));
  }, []);

  const groups = useMemo<ProfessorGroup[]>(() => {
    const planById = new Map(plans.map((p) => [p.id, p]));
    const profOf = (s: Schedule, plan: Plan) => {
      const id = s.professorId ?? plan.professorId;
      return { key: id != null ? String(id) : NO_PROF, name: s.professorName ?? plan.professorName ?? 'Sin profesor asignado' };
    };

    // professor key → plan id → classes
    const map = new Map<string, { name: string; plans: Map<number, Schedule[]> }>();
    const add = (key: string, name: string, planId: number, s: Schedule | null) => {
      if (!map.has(key)) map.set(key, { name, plans: new Map() });
      const g = map.get(key)!;
      if (!g.plans.has(planId)) g.plans.set(planId, []);
      if (s) g.plans.get(planId)!.push(s);
    };

    const plansWithClasses = new Set<number>();
    for (const s of schedules) {
      const plan = s.planId != null ? planById.get(s.planId) : undefined;
      if (!plan) continue;
      plansWithClasses.add(plan.id);
      const prof = profOf(s, plan);
      add(prof.key, prof.name, plan.id, s);
    }
    for (const plan of plans) {
      if (plansWithClasses.has(plan.id)) continue;
      add(plan.professorId != null ? String(plan.professorId) : NO_PROF, plan.professorName ?? 'Sin profesor asignado', plan.id, null);
    }

    const result: ProfessorGroup[] = [...map.entries()].map(([key, g]) => ({
      key,
      name: g.name,
      plans: [...g.plans.entries()].map(([planId, classes]) => {
        const plan = planById.get(planId)!;
        const others = new Map<string, string[]>();
        for (const s of [...schedules].sort(byDayAndTime)) {
          if (s.planId !== planId) continue;
          const prof = profOf(s, plan);
          if (prof.key === key) continue;
          const days = others.get(prof.name) ?? [];
          const d = DAY_SHORT[s.dayOfWeek] ?? s.dayOfWeek;
          if (!days.includes(d)) days.push(d);
          others.set(prof.name, days);
        }
        return {
          plan,
          classes: [...classes].sort(byDayAndTime),
          sharedWith: [...others.entries()].map(([name, days]) => ({ name, days })),
          students: students.filter((st) => st.enrolledPlans?.some((ep) => ep.id === planId)),
        };
      }).sort((a, b) => (a.plan.displayOrder ?? 0) - (b.plan.displayOrder ?? 0) || a.plan.name.localeCompare(b.plan.name)),
    }));
    // Named professors alphabetically; "Sin profesor asignado" last.
    return result.sort((a, b) => (a.key === NO_PROF ? 1 : b.key === NO_PROF ? -1 : a.name.localeCompare(b.name)));
  }, [plans, schedules, students]);

  const shown = selected === 'all' ? groups : groups.filter((g) => g.key === selected);
  const paymentOf = (studentId: number) => payments.find((p) => p.studentId === studentId);

  const activePlanIds = useMemo(() => new Set(plans.map((p) => p.id)), [plans]);
  /** Active plans the student is in: the month fee is the sum of their prices. */
  const enrolledOf = (student: Student) => (student.enrolledPlans ?? []).filter((ep) => activePlanIds.has(ep.id));

  /**
   * A payment covers the student's whole month (every plan), so each plan gets its part in proportion to
   * the plans' prices. paid = what came in for this plan; owed = what is still missing for it.
   * - pending: the month fee with the student's standing discount (same as "Registrar pago" pre-fills).
   * - partial: the payment's own net (paid + remaining), which already carries the discount it was made with.
   * Family members are separate records with their own payment, so a guardian paying everyone at once
   * still lands on each child's plan.
   */
  const planMoney = (student: Student, planId: number): { paid: number; owed: number } => {
    const enrolled = enrolledOf(student);
    const p = paymentOf(student.id);
    if (p) {
      const paid = Math.round(Number(p.amount));
      const net = paid + Math.max(0, Math.round(Number(p.remaining ?? 0)));
      const paidPart = allocate(paid, enrolled).get(planId) ?? (enrolled.length === 0 ? paid : 0);
      const netPart = allocate(net, enrolled).get(planId) ?? (enrolled.length === 0 ? net : 0);
      return { paid: paidPart, owed: Math.max(0, netPart - paidPart) };
    }
    if (statusOf(student.id) === 'review') return { paid: 0, owed: 0 };
    const fee = enrolled.reduce((sum, ep) => sum + (ep.price ?? 0), 0);
    const disc = Number(student.monthlyDiscount ?? 0);
    const net = disc <= 0 ? fee
      : student.monthlyDiscountType === 'PERCENT' ? Math.round(fee * (1 - disc / 100)) : Math.max(0, fee - disc);
    return { paid: 0, owed: allocate(net, enrolled).get(planId) ?? 0 };
  };
  const planShare = (student: Student, planId: number) => planMoney(student, planId).paid;

  /**
   * Family groups, for the label: students linked by the guardian's RUT/email, or a student whose own
   * RUT/email is another's guardian (a parent who also trains), the same links the family payment uses.
   */
  const familyOf = useMemo(() => {
    const parent = new Map<number, number>();
    const find = (id: number): number => {
      const p = parent.get(id) ?? id;
      if (p === id) return id;
      const root = find(p);
      parent.set(id, root);
      return root;
    };
    const owner = new Map<string, number>();
    const link = (key: string, id: number) => {
      if (!key) return;
      const other = owner.get(key);
      if (other == null) owner.set(key, id);
      else parent.set(find(id), find(other));
    };
    const mail = (e?: string | null) => (e ?? '').trim().toLowerCase();
    students.forEach((s) => {
      link(normRut(s.guardianRut) && `rut:${normRut(s.guardianRut)}`, s.id);
      link(mail(s.guardianEmail) && `mail:${mail(s.guardianEmail)}`, s.id);
    });
    // A student's own RUT/email only joins a group that a guardian field already created.
    students.forEach((s) => {
      [normRut(s.rut) && `rut:${normRut(s.rut)}`, mail(s.email) && `mail:${mail(s.email)}`].forEach((key) => {
        const other = key ? owner.get(key) : undefined;
        if (other != null && other !== s.id) parent.set(find(s.id), find(other));
      });
    });
    const groups = new Map<number, Student[]>();
    students.forEach((s) => groups.set(find(s.id), [...(groups.get(find(s.id)) ?? []), s]));
    const out = new Map<number, { label: string; names: string[] }>();
    groups.forEach((list) => {
      if (list.length < 2) return;
      const guardian = list.find((s) => s.guardianName)?.guardianName;
      const label = guardian ? `Fam. ${guardian.trim()}` : 'Familia';
      list.forEach((s) => out.set(s.id, { label, names: list.filter((o) => o.id !== s.id).map((o) => o.name) }));
    });
    return out;
  }, [students]);

  const collectedOf = (row: PlanRow) => row.students.reduce((sum, s) => sum + planShare(s, row.plan.id), 0);

  const countStatuses = (list: Student[]) => {
    const c = { paid: 0, partial: 0, review: 0, pending: 0 };
    list.forEach((s) => { c[statusOf(s.id)]++; });
    return c;
  };

  const sections: ProfessorReportSection[] = shown.flatMap((g) => g.plans.map((row) => ({
    professor: g.name,
    plan: row.plan.name,
    price: row.plan.price ?? 0,
    classes: row.classes.map(classLabel).join(', ') || 'Sin horario',
    collected: collectedOf(row),
    sharedWith: row.sharedWith.map((o) => `${o.name} (${o.days.join(', ')})`).join('; '),
    students: row.students.map((s) => {
      const p = paymentOf(s.id);
      return {
        name: s.name,
        status: STATUS_LABEL[statusOf(s.id)],
        paid: planShare(s, row.plan.id),
        paidMonth: p ? Number(p.amount) : 0,
        plansCount: s.enrolledPlans?.length ?? 0,
      };
    }),
  })));

  const togglePlan = (k: string) => setOpenPlans((prev) => {
    const next = new Set(prev);
    if (next.has(k)) next.delete(k); else next.add(k);
    return next;
  });

  if (!loaded) return <p className="text-sm text-gray-400 py-6 text-center">Cargando…</p>;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3 bg-gray-900 border border-gray-800 rounded-xl p-5">
        <div className="flex-1 min-w-[220px]">
          <label className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5">Profesor</label>
          <FormSelect value={selected} onChange={(e) => setSelected(e.target.value)} className="max-w-sm">
            <option value="all">Todos los profesores</option>
            {groups.map((g) => <option key={g.key} value={g.key}>{g.name}</option>)}
          </FormSelect>
        </div>
        {sections.length > 0 && (
          <div className="flex gap-2">
            <button
              onClick={() => exportByProfessorExcel(sections, month, year)}
              className="px-3 py-2 rounded-lg border border-green-600 text-green-500 hover:bg-green-950/40 text-sm font-medium transition-colors"
            >
              Excel
            </button>
            <button
              onClick={() => exportByProfessorPDF(sections, month, year)}
              className="px-3 py-2 rounded-lg border border-red-500 text-red-400 hover:bg-red-950/40 text-sm font-medium transition-colors"
            >
              PDF
            </button>
          </div>
        )}
      </div>

      {shown.length === 0 && (
        <p className="text-sm text-gray-400 py-4 text-center">No hay planes activos.</p>
      )}

      {shown.map((g) => {
        const distinct = new Map<number, Student>();
        g.plans.forEach((r) => r.students.forEach((s) => distinct.set(s.id, s)));
        const total = countStatuses([...distinct.values()]);
        const collected = g.plans.reduce((sum, r) => sum + collectedOf(r), 0);
        return (
          <div key={g.key} className="bg-white rounded-xl shadow-sm p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
              <h2 className="text-lg font-semibold text-gray-800">{g.name}</h2>
              <p className="text-sm text-gray-500">
                {MONTH_NAMES[month - 1]} {year} · {distinct.size} alumno{distinct.size !== 1 ? 's' : ''} · {total.paid} pagado{total.paid !== 1 ? 's' : ''}
                <span className="ml-2 font-semibold text-gray-800">Recaudado {formatCLP(collected)}</span>
              </p>
            </div>
            {g.key !== 'none' && (() => {
              const pct = Math.min(100, Number(percents[g.key] || 0));
              return (
                <div className="flex flex-wrap items-center gap-2 -mt-2 mb-4 text-sm text-gray-600">
                  <label htmlFor={`pct-${g.key}`}>Calcular</label>
                  <div className="relative">
                    <input
                      id={`pct-${g.key}`}
                      type="text"
                      inputMode="numeric"
                      placeholder="50"
                      value={percents[g.key] ?? ''}
                      onChange={(e) => setPercent(g.key, e.target.value)}
                      className="w-16 pl-2 pr-6 py-1 rounded-lg border border-gray-300 text-gray-900 text-right"
                    />
                    <span className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400">%</span>
                  </div>
                  <span>de lo recaudado:</span>
                  <span className="font-bold text-gray-900">{pct > 0 ? formatCLP(Math.round(collected * pct / 100)) : '—'}</span>
                </div>
              );
            })()}

            <div className="space-y-3">
              {g.plans.map((row) => {
                const k = `${g.key}-${row.plan.id}`;
                const c = countStatuses(row.students);
                const rowCollected = collectedOf(row);
                const rowOwed = row.students.reduce((sum, st) => sum + planMoney(st, row.plan.id).owed, 0);
                const open = openPlans.has(k);
                return (
                  <div key={k} className="border border-gray-200 rounded-lg overflow-hidden">
                    <div
                      className={`p-4 ${row.students.length > 0 ? 'cursor-pointer hover:bg-gray-50' : ''}`}
                      onClick={() => row.students.length > 0 && togglePlan(k)}
                      role={row.students.length > 0 ? 'button' : undefined}
                      aria-expanded={row.students.length > 0 ? open : undefined}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 font-semibold text-gray-800">
                            {row.students.length > 0 && (
                              <CaretRight size={14} weight="bold" className={`text-gray-400 transition-transform ${open ? 'rotate-90' : ''}`} />
                            )}
                            {row.plan.name}
                            {row.plan.price ? <span className="ml-2 text-sm font-normal text-gray-500">{formatCLP(row.plan.price)} / mes</span> : null}
                          </div>
                          <div className="flex flex-wrap gap-1.5 mt-2">
                            {row.classes.length === 0 ? (
                              <span className="text-xs text-gray-400">Sin horario (profesor a cargo del plan)</span>
                            ) : row.classes.map((s) => (
                              <span key={s.id} className="text-xs px-2 py-0.5 rounded bg-gray-100 text-gray-700">{classLabel(s)}</span>
                            ))}
                          </div>
                          {row.sharedWith.length > 0 && (
                            <p className="text-xs text-gray-500 mt-1.5">
                              Plan compartido · {row.sharedWith.map((o) => `${o.name}: ${o.days.join(', ')}`).join(' · ')}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-2 text-center w-full sm:w-auto">
                          <div className="w-full sm:w-auto text-left sm:text-center sm:pr-4 sm:border-r border-gray-200">
                            <div className="text-xl sm:text-2xl font-bold text-gray-900">{formatCLP(rowCollected)}</div>
                            <div className="text-xs text-gray-500">Recaudado</div>
                            {rowOwed > 0 && <div className="text-[11px] text-red-500 mt-0.5">por cobrar {formatCLP(rowOwed)}</div>}
                          </div>
                          <div>
                            <div className="text-xl sm:text-2xl font-bold text-gray-900">{row.students.length}</div>
                            <div className="text-xs text-gray-500">Alumnos</div>
                          </div>
                          <div>
                            <div className="text-xl sm:text-2xl font-bold text-green-600">{c.paid}</div>
                            <div className="text-xs text-gray-500">Pagados</div>
                          </div>
                          {c.partial > 0 && (
                            <div>
                              <div className="text-xl sm:text-2xl font-bold text-orange-500">{c.partial}</div>
                              <div className="text-xs text-gray-500">Abono</div>
                            </div>
                          )}
                          {c.review > 0 && (
                            <div>
                              <div className="text-xl sm:text-2xl font-bold text-blue-600">{c.review}</div>
                              <div className="text-xs text-gray-500">En revisión</div>
                            </div>
                          )}
                          <div>
                            <div className="text-xl sm:text-2xl font-bold text-red-600">{c.pending}</div>
                            <div className="text-xs text-gray-500">Pendientes</div>
                          </div>
                        </div>
                      </div>
                    </div>

                    {open && (
                      <div className="border-t border-gray-100">
                        {GROUPS.map((grp) => {
                          const list = row.students.filter((st) => statusOf(st.id) === grp.status);
                          if (list.length === 0) return null;
                          const money = list.map((st) => ({ st, ...planMoney(st, row.plan.id) }));
                          const paidSum = money.reduce((sum, m) => sum + m.paid, 0);
                          const owedSum = money.reduce((sum, m) => sum + m.owed, 0);
                          return (
                            <div key={grp.status}>
                              <div className="flex items-center justify-between px-4 py-2 bg-gray-50 text-xs font-semibold uppercase tracking-wider">
                                <span className={grp.color}>{grp.title} ({list.length})</span>
                                <span className="text-gray-600 normal-case tracking-normal">
                                  {grp.status === 'pending' ? `por cobrar ${formatCLP(owedSum)}`
                                    : grp.status === 'review' ? 'revisar en Pagos → Por mes'
                                    : formatCLP(paidSum)}
                                </span>
                              </div>
                              <ul className="divide-y divide-gray-100">
                                {money.map(({ st, paid, owed }) => {
                                  const p = paymentOf(st.id);
                                  const enrolled = enrolledOf(st);
                                  const fam = familyOf.get(st.id);
                                  const otherPlans = enrolled.filter((ep) => ep.id !== row.plan.id).map((ep) => ep.name);
                                  return (
                                    <li key={st.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
                                      <div className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1">
                                        <Link to={`/admin/students/${st.id}`} className="text-gray-800 hover:text-primary-600 hover:underline truncate">
                                          {st.name}
                                        </Link>
                                        {otherPlans.length > 0 && (
                                          <span
                                            title={`También en: ${otherPlans.join(', ')}${p ? ` · pago del mes ${formatCLP(Number(p.amount))}` : ''}`}
                                            className="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-500 cursor-help"
                                          >
                                            {enrolled.length} planes
                                          </span>
                                        )}
                                        {fam && (
                                          <span
                                            title={`Mismo apoderado: ${fam.names.join(', ')}`}
                                            className="text-[11px] px-1.5 py-0.5 rounded bg-purple-50 text-purple-600 cursor-help"
                                          >
                                            {fam.label}
                                          </span>
                                        )}
                                      </div>
                                      <div className="flex items-center gap-3 ml-auto">
                                        {grp.status === 'paid' && <span className="font-medium text-green-700">{formatCLP(paid)}</span>}
                                        {grp.status === 'partial' && (
                                          <span className="text-xs">
                                            <span className="font-medium text-orange-600">{formatCLP(paid)}</span>
                                            <span className="text-gray-500"> · debe {formatCLP(owed)}</span>
                                          </span>
                                        )}
                                        {grp.status === 'pending' && <span className="text-xs text-red-600">debe {formatCLP(owed)}</span>}
                                        {grp.status === 'review' && <span className="text-xs text-blue-600">En revisión</span>}
                                        {canEdit && grp.status === 'partial' && p && (
                                          <button onClick={() => onAbono(p)} className="text-xs font-medium text-primary-600 border border-primary-200 rounded px-2 py-1 hover:bg-primary-50">
                                            Abonar
                                          </button>
                                        )}
                                        {canEdit && grp.status === 'pending' && (
                                          <button onClick={() => onRegister(st.id)} className="text-xs font-medium text-primary-600 border border-primary-200 rounded px-2 py-1 hover:bg-primary-50">
                                            Registrar
                                          </button>
                                        )}
                                      </div>
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

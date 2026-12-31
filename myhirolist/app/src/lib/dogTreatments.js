export const DOG_TREATMENT_CATEGORIES = ["Heartworm", "Intestinal worms", "Flea & tick"];

export function treatmentDateKey(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return null;
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}

function parseDateKey(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return Number.isNaN(date.getTime()) ? null : { date, year, month: month - 1, day };
}

function formatUtcDate(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

export function addTreatmentInterval(dateKey, value, unit) {
  const parsed = parseDateKey(dateKey);
  const amount = Math.max(0, Math.round(Number(value) || 0));
  if (!parsed || amount <= 0) return null;

  if (unit === "days" || unit === "weeks") {
    const result = new Date(parsed.date);
    result.setUTCDate(result.getUTCDate() + amount * (unit === "weeks" ? 7 : 1));
    return formatUtcDate(result);
  }

  const monthsToAdd = unit === "years" ? amount * 12 : amount;
  const rawMonth = parsed.month + monthsToAdd;
  const targetYear = parsed.year + Math.floor(rawMonth / 12);
  const targetMonth = ((rawMonth % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return formatUtcDate(new Date(Date.UTC(targetYear, targetMonth, Math.min(parsed.day, lastDay))));
}

export function nextTreatmentDue(schedule) {
  return addTreatmentInterval(schedule?.lastGiven, schedule?.frequencyValue, schedule?.frequencyUnit);
}

export function dueDogTreatments(dogTreatments, dogs, today = treatmentDateKey()) {
  const dogNames = new Map((dogs || []).map((dog) => [dog.id, dog.name]));
  return (dogTreatments?.schedules || [])
    .map((schedule) => ({ ...schedule, nextDue: nextTreatmentDue(schedule), dogName: dogNames.get(schedule.dogId) || "Dog" }))
    .filter((schedule) => schedule.product?.trim() && schedule.nextDue && schedule.nextDue <= today)
    .map((schedule) => ({
      ...schedule,
      overdueDays: Math.max(0, Math.floor((new Date(`${today}T00:00:00Z`) - new Date(`${schedule.nextDue}T00:00:00Z`)) / 86400000)),
    }))
    .sort((a, b) => a.nextDue.localeCompare(b.nextDue) || a.dogName.localeCompare(b.dogName));
}

function defaultSchedule(dogId, category, idFactory) {
  return {
    id: idFactory(),
    dogId,
    category,
    product: "",
    frequencyValue: 0,
    frequencyUnit: "months",
    lastGiven: null,
    trackStock: true,
    stockOnHand: 0,
    reorderAt: 1,
  };
}

function productKey(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function stockKey(schedule) {
  const product = productKey(schedule.product);
  return product ? JSON.stringify([schedule.category, product]) : null;
}

export function matchingTreatmentSchedules(schedules, schedule) {
  const key = stockKey(schedule);
  return key ? schedules.filter((item) => stockKey(item) === key) : [];
}

function scheduleStock(schedule) {
  return {
    stockOnHand: Number(schedule.stockOnHand ?? 0),
    reorderAt: Number(schedule.reorderAt ?? 1),
  };
}

export function dogTreatmentStocks(treatments) {
  const saved = treatments?.stockByTreatment || {};
  const stocks = { ...saved };
  for (const schedule of treatments?.schedules || []) {
    const key = stockKey(schedule);
    if (!key || saved[key] || schedule.trackStock === false) continue;
    if (schedule.stockOnHand == null && schedule.reorderAt == null) continue;

    // Older schedules stored each dog's share of the supply.
    const legacy = scheduleStock(schedule);
    const total = stocks[key] || { stockOnHand: 0, reorderAt: 0 };
    stocks[key] = {
      stockOnHand: total.stockOnHand + legacy.stockOnHand,
      reorderAt: total.reorderAt + legacy.reorderAt,
    };
  }
  return stocks;
}

export function dogTreatmentStock(stocks, schedule) {
  return stocks[stockKey(schedule)] || scheduleStock(schedule);
}

function withoutScheduleStock(schedule) {
  const { stockOnHand, reorderAt, ...settings } = schedule;
  return settings;
}

function syncTreatmentShopping(list, schedules, stocks, idFactory) {
  const current = list || [];
  const openTreatmentItems = current.filter((item) => item.source === "dog-treatment" && !item.checked);
  const preserved = current.filter((item) => item.source !== "dog-treatment" || item.checked);
  const existingByProduct = new Map();
  for (const item of openTreatmentItems) {
    const key = productKey(item.name);
    if (key && !existingByProduct.has(key)) existingByProduct.set(key, item);
  }

  const lowByProduct = new Map();
  for (const schedule of schedules || []) {
    const product = schedule?.product?.trim();
    const stock = dogTreatmentStock(stocks, schedule);
    const low =
      schedule?.trackStock !== false &&
      product &&
      stock.stockOnHand <= stock.reorderAt;
    if (!low) continue;

    const key = productKey(product);
    const group = lowByProduct.get(key) || { name: product, schedules: [] };
    group.schedules.push(schedule);
    lowByProduct.set(key, group);
  }

  const generated = [];
  for (const [key, group] of lowByProduct) {
    const existing = existingByProduct.get(key);
    const categories = [...new Set(group.schedules.map((schedule) => schedule.category).filter(Boolean))];
    generated.push({
      id: existing?.id || idFactory(),
      name: group.name,
      quantity: group.schedules.length,
      checked: false,
      source: "dog-treatment",
      scheduleId: group.schedules[0].id,
      scheduleIds: group.schedules.map((schedule) => schedule.id),
      reason: `${categories.join(" + ") || "Treatment"} · low stock`,
    });
  }

  return [...generated, ...preserved];
}

export function migrateDogTreatmentStock(data, idFactory) {
  const treatments = data.dogTreatments;
  const schedules = treatments?.schedules || [];
  const hasLegacyStock = (schedule) =>
    stockKey(schedule) && (schedule.stockOnHand != null || schedule.reorderAt != null);
  if (!schedules.some(hasLegacyStock)) return data;

  const stocks = dogTreatmentStocks(treatments);
  const nextSchedules = schedules.map((schedule) =>
    hasLegacyStock(schedule) ? withoutScheduleStock(schedule) : schedule
  );
  return {
    ...data,
    dogTreatments: { ...treatments, schedules: nextSchedules, stockByTreatment: stocks },
    dogShoppingList: syncTreatmentShopping(data.dogShoppingList, nextSchedules, stocks, idFactory),
  };
}

export function updateDogTreatmentSchedule(data, dogId, category, patch, idFactory) {
  const treatments = data.dogTreatments || { schedules: [], history: [] };
  const schedules = treatments.schedules || [];
  const index = schedules.findIndex((schedule) => schedule.dogId === dogId && schedule.category === category);
  const base = index >= 0 ? schedules[index] : defaultSchedule(dogId, category, idFactory);
  const { stockOnHand, reorderAt, ...settings } = patch;
  const stocks = dogTreatmentStocks(treatments);
  const oldKey = stockKey(base);
  const updated = { ...(oldKey ? withoutScheduleStock(base) : base), ...settings };
  const key = stockKey(updated);
  const editsStock = stockOnHand != null || reorderAt != null;
  const draftStock = !oldKey && (base.stockOnHand > 0 || (base.reorderAt ?? 1) !== 1);

  if (editsStock || (key && draftStock && !stocks[key])) {
    const stock = dogTreatmentStock(stocks, updated);
    const nextStock = {
      stockOnHand: stockOnHand ?? stock.stockOnHand,
      reorderAt: reorderAt ?? stock.reorderAt,
    };
    if (key) stocks[key] = nextStock;
    else Object.assign(updated, nextStock);
  }
  const nextSchedule = key ? withoutScheduleStock(updated) : updated;
  const nextSchedules =
    index >= 0
      ? schedules.map((schedule, scheduleIndex) => (scheduleIndex === index ? nextSchedule : schedule))
      : [...schedules, nextSchedule];

  return {
    ...data,
    dogTreatments: { ...treatments, schedules: nextSchedules, stockByTreatment: stocks },
    dogShoppingList: syncTreatmentShopping(data.dogShoppingList, nextSchedules, stocks, idFactory),
  };
}

export function recordDogTreatment(data, scheduleId, givenDate = treatmentDateKey(), idFactory) {
  const treatments = data.dogTreatments || { schedules: [], history: [] };
  const schedule = (treatments.schedules || []).find((item) => item.id === scheduleId);
  if (!schedule?.product?.trim() || !parseDateKey(givenDate)) return data;

  const key = stockKey(schedule);
  const history = treatments.history || [];
  const matching = matchingTreatmentSchedules(treatments.schedules, schedule).filter(
    (item) => !history.some((entry) =>
      entry.scheduleId === item.id && entry.givenAt === givenDate && stockKey(entry) === key
    )
  );
  if (!matching.length) return data;

  const matchingIds = new Set(matching.map((item) => item.id));
  const stocks = dogTreatmentStocks(treatments);
  const dosesUsed = matching.filter((item) => item.trackStock !== false).length;
  if (dosesUsed) {
    const stock = dogTreatmentStock(stocks, schedule);
    stocks[key] = { ...stock, stockOnHand: Math.max(0, stock.stockOnHand - dosesUsed) };
  }
  const nextSchedules = treatments.schedules.map((item) =>
    matchingIds.has(item.id)
      ? { ...withoutScheduleStock(item), lastGiven: givenDate }
      : item
  );
  const historyEntries = matching.map((item) => ({
    id: idFactory(),
    scheduleId: item.id,
    dogId: item.dogId,
    category: item.category,
    product: item.product.trim(),
    givenAt: givenDate,
  }));

  return {
    ...data,
    dogTreatments: {
      ...treatments,
      schedules: nextSchedules,
      history: [...historyEntries, ...history],
      stockByTreatment: stocks,
    },
    dogShoppingList: syncTreatmentShopping(data.dogShoppingList, nextSchedules, stocks, idFactory),
  };
}

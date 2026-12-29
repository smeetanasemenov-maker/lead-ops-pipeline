const freeDomains = new Set([
  'gmail.com',
  'yahoo.com',
  'hotmail.com',
  'outlook.com',
  'mail.ru',
  'yandex.ru',
  'icloud.com'
]);

const SIZE_SCORES = {
  '1-20': 10,
  '21-50': 20,
  '51-200': 30,
  '201-500': 40,
  '500+': 45
};

export const INT4_MAX = 2147483647;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const EMAIL_RE = /^[^\s@\x00-\x1f]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
    this.expose = true;
  }
}

export function validateLead(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Ожидается JSON-объект.');
  }
  if (input.website) {
    throw new ValidationError('Заявка отклонена: заполнено защитное поле.');
  }

  const lead = {};
  for (const key of ['full_name', 'email', 'company', 'role', 'company_size', 'utm_source', 'utm_medium', 'utm_campaign', 'notes']) {
    if (input[key] != null && typeof input[key] !== 'string') {
      throw new ValidationError('Поле ' + key + ' должно быть строкой.');
    }
    const raw = input[key] || '';
    if (raw.includes('\u0000') || (key !== 'notes' && CONTROL_CHAR_RE.test(raw))) {
      throw new ValidationError('Поле ' + key + ' содержит недопустимые управляющие символы.');
    }
    lead[key] = raw.trim();
    if (lead[key].length > (key === 'notes' ? 5000 : 254)) {
      throw new ValidationError('Слишком длинное поле: ' + key);
    }
  }

  lead.email = lead.email.toLowerCase();
  if (!lead.full_name || !lead.company) {
    throw new ValidationError('Укажите имя и компанию.');
  }
  if (!EMAIL_RE.test(lead.email)) {
    throw new ValidationError('Укажите корректный email.');
  }

  lead.company_size ||= '1-20';
  if (!Object.hasOwn(SIZE_SCORES, lead.company_size)) {
    throw new ValidationError('Выберите размер компании.');
  }

  const rawMonthly = input.monthly_leads;
  if (rawMonthly === undefined || rawMonthly === null || rawMonthly === '') {
    lead.monthly_leads = 0;
  } else if (typeof rawMonthly === 'number' || typeof rawMonthly === 'string') {
    const str = typeof rawMonthly === 'string' ? rawMonthly.trim() : null;
    if (str === '') {
      lead.monthly_leads = 0;
    } else {
      lead.monthly_leads = Number(rawMonthly);
    }
  } else {
    throw new ValidationError('Количество лидов должно быть целым неотрицательным числом.');
  }

  if (!Number.isSafeInteger(lead.monthly_leads) || lead.monthly_leads < 0 || lead.monthly_leads > INT4_MAX) {
    throw new ValidationError(`Количество лидов должно быть целым числом от 0 до ${INT4_MAX}.`);
  }

  lead.email_domain = lead.email.split('@')[1];
  lead.utm_source ||= 'direct';
  return lead;
}

export function scoreLead(lead) {
  const size = Object.hasOwn(SIZE_SCORES, lead.company_size) ? SIZE_SCORES[lead.company_size] : 10;
  const role = /c[ -]?level|\b(?:vp|head|director|founder|chief|ceo|cto|cfo|coo|cmo|cro)\b/i.test(lead.role || '')
    ? 25
    : /manager|lead/i.test(lead.role || '')
      ? 15
      : 8;
  const volume = lead.monthly_leads >= 2000 ? 20 : lead.monthly_leads >= 500 ? 15 : lead.monthly_leads >= 100 ? 10 : 5;
  const domain = (lead.email_domain || lead.email?.split('@')[1] || '').toLowerCase();
  const icp_score = Math.min(100, size + role + volume + (domain && !freeDomains.has(domain) ? 10 : 0));
  const segment = ['500+', '201-500'].includes(lead.company_size)
    ? 'Enterprise'
    : lead.company_size === '51-200'
      ? 'Mid-Market'
      : 'SMB';

  return {
    icp_score,
    segment,
    priority: icp_score >= 75 ? 'Hot' : icp_score >= 50 ? 'Warm' : 'Nurture',
    routing_owner:
      segment === 'Enterprise'
        ? 'AE Enterprise Team'
        : segment === 'Mid-Market'
          ? 'AE Mid-Market Team'
          : 'SDR Inbound Queue'
  };
}

// The one shape every renderer reads. See validatePrData for the contract.
const RESULTS = ['pass', 'fail', 'partial', 'not tested'];
const isStr = (v) => typeof v === 'string';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validatePrData(d) {
  const errors = [];
  if (!isObj(d)) return { ok: false, errors: ['PrData must be an object'] };
  if (!isStr(d.title) || !d.title.trim()) errors.push('title must be a non-empty string');
  if (!isStr(d.intent) || !d.intent.trim()) errors.push('intent must be a non-empty string');

  if (!Array.isArray(d.requirements)) errors.push('requirements must be an array');
  else d.requirements.forEach((r, i) => {
    if (!isObj(r) || !isStr(r.id) || !isStr(r.text) || !isStr(r.source)) {
      errors.push(`requirements[${i}] needs string id, text and source`);
    }
  });

  if (d.spec_link !== null && !isStr(d.spec_link)) errors.push('spec_link must be a string or null');

  const v = d.verification;
  if (!isObj(v)) errors.push('verification must be an object');
  else {
    if (typeof v.recorded !== 'boolean') errors.push('verification.recorded must be a boolean');
    const c = v.counts;
    if (!isObj(c) || ['passed', 'failed', 'not_tested'].some((k) => !Number.isInteger(c[k]))) {
      errors.push('verification.counts needs integer passed, failed and not_tested');
    }
    if (!Array.isArray(v.rows)) errors.push('verification.rows must be an array');
    else v.rows.forEach((r, i) => {
      if (!isObj(r) || !isStr(r.requirement) || !isStr(r.how)) errors.push(`verification.rows[${i}] needs string requirement and how`);
      else if (!RESULTS.includes(r.result)) errors.push(`verification.rows[${i}].result must be one of ${RESULTS.join(', ')}`);
      else if (!Array.isArray(r.checks) || r.checks.some((k) => !isObj(k) || !isStr(k.id) || !isStr(k.title) || !isStr(k.checker) || !isStr(k.result))) {
        errors.push(`verification.rows[${i}].checks needs string id, title, checker and result`);
      }
    });
  }

  if (!Array.isArray(d.needs_human) || d.needs_human.some((s) => !isStr(s))) errors.push('needs_human must be an array of strings');

  const impl = d.implementation;
  if (impl !== null && (!isObj(impl) || !isStr(impl.architecture) || !Array.isArray(impl.details))) {
    errors.push('implementation must be null or {architecture, details[]}');
  }
  const arch = d.architecture;
  if (arch !== null && (!isObj(arch) || !Array.isArray(arch.parts) || !Array.isArray(arch.links))) {
    errors.push('architecture must be null or {parts[], links[]}');
  }
  const demo = d.demo;
  if (demo !== null && !isObj(demo)) errors.push('demo must be null or an object');
  else if (demo && typeof demo.narrated !== 'boolean') errors.push('demo.narrated must be a boolean');

  return { ok: errors.length === 0, errors };
}

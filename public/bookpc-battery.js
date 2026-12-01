(() => {
  const currentUrl = '/api/battery/status';
  const pollMs = 20_000;
  const freshMs = 90_000;
  const stamp = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const shortTime = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit',
  });
  const clockTime = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const amount = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

  const percentLabel = (sample) => Number.isInteger(sample?.percent) ? `${sample.percent}%` : '—';
  const isFresh = (sample) => Number.isFinite(sample?.measuredAt) && Date.now() - sample.measuredAt <= freshMs;

  function searchDevices(input) {
    const cards = [...document.querySelectorAll('[data-bookpc-number]')];
    const status = document.getElementById('battery-device-search-status');
    const initial = new URL(location.href).searchParams.get('lapid');
    if (initial && /^\d+$/.test(initial)) input.value = initial;

    function filter(remember) {
      const query = input.value.trim().replace(/^[#№]\s*/, '').replace(/^0+(?=\d)/, '');
      const exact = cards.some(card => card.dataset.bookpcNumber === query);
      let matches = 0;
      for (const card of cards) {
        const number = card.dataset.bookpcNumber;
        card.hidden = exact ? number !== query : !number.startsWith(query);
        if (!card.hidden) matches++;
      }
      status.hidden = matches > 0 || !query;

      if (remember) {
        const url = new URL(location.href);
        if (exact) url.searchParams.set('lapid', query);
        else url.searchParams.delete('lapid');
        window.history.replaceState(null, '', url);
      }
    }

    input.addEventListener('input', () => filter(true));
    filter(false);
  }

  function powerLabel(sample) {
    const power = sample.ac === true ? 'От сети' : sample.ac === false ? 'От батареи' : 'Питание неизвестно';
    const charging = sample.charging === true ? 'заряжается' : sample.charging === false ? 'зарядка не идёт' : 'статус зарядки неизвестен';
    return `${power} · ${charging}`;
  }

  function holdingTime(startedAt) {
    const minutes = Math.max(0, Math.floor((Date.now() - startedAt) / 60_000));
    if (minutes >= 1440) return `${Math.floor(minutes / 1440)} д. ${Math.floor(minutes / 60) % 24} ч`;
    if (minutes >= 60) return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
    return minutes ? `${minutes} мин` : 'меньше минуты';
  }

  async function json(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(url, { cache: 'no-store', signal: controller.signal, ...options });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  function poll(read) {
    let updating = false;

    async function refresh() {
      if (updating || document.hidden) return;
      updating = true;
      try {
        await read();
      } finally {
        updating = false;
      }
    }

    refresh();
    setInterval(refresh, pollMs);
    document.addEventListener('visibilitychange', refresh);
  }

  function liveBattery(cards) {
    let reported = new Map();
    let unavailable = false;
    let loading = true;

    function cardPower(sample, last) {
      if (sample.charging === true) return last ? 'Заряжался' : 'Заряжается';
      if (sample.ac === false) return last ? 'Был без зарядки' : 'Не на зарядке';
      if (sample.charging === false) {
        if (sample.ac === true) return last ? 'Был от сети без зарядки' : 'От сети без зарядки';
        return last ? 'Не заряжался' : 'Не заряжается';
      }
      return sample.ac === true ? 'От сети, статус зарядки неизвестен' : 'Статус зарядки неизвестен';
    }

    function render() {
      for (const card of cards) {
        if (!card.dataset.batteryDevice) continue;
        const sample = reported.get(card.dataset.batteryDevice);
        const percent = card.querySelector('[data-battery-percent]');
        const power = card.querySelector('[data-battery-power]');
        const status = card.querySelector('[data-battery-status]');
        const meter = card.querySelector('[data-battery-meter]');
        const fill = card.querySelector('[data-battery-fill]');
        const hasPercent = Number.isInteger(sample?.percent);
        percent.textContent = percentLabel(sample);
        power.hidden = false;
        if (meter && fill) {
          meter.hidden = !hasPercent;
          fill.style.width = hasPercent ? `${sample.percent}%` : '0';
        }
        status.hidden = !sample;
        if (!sample) {
          card.dataset.batteryState = '';
          power.textContent = loading ? 'Проверяем заряд…' : unavailable ? 'Нет связи' : 'Нет замеров';
          continue;
        }
        const last = unavailable || !isFresh(sample);
        let state = hasPercent && sample.percent < 20 ? 'low' : '';
        if (last) state = 'last';
        else if (sample.charging === true) state = 'charging';
        card.dataset.batteryState = state;
        power.textContent = cardPower(sample, last);
        status.textContent = last ? `Последний замер · ${stamp.format(sample.measuredAt)}`
          : `Обновлено в ${shortTime.format(sample.measuredAt)}`;
      }
    }

    poll(async () => {
      try {
        const { devices } = await json(currentUrl);
        reported = new Map(devices.map(sample => [String(sample.computerId), sample]));
        unavailable = false;
      } catch {
        unavailable = true;
      }
      loading = false;
      render();
    });
    return render;
  }

  function pairing(dialog) {
    const title = dialog.querySelector('h2');
    const code = dialog.querySelector('[data-battery-pairing-code]');
    const status = dialog.querySelector('[data-battery-pairing-status]');
    const retry = dialog.querySelector('[data-battery-pairing-retry]');
    const pending = new Map();
    let computerId;
    let view = 0;
    let expiration;

    async function issueCode() {
      const currentView = ++view;
      const computer = computerId;
      clearTimeout(expiration);
      code.textContent = '';
      status.textContent = 'Готовим код…';
      retry.hidden = true;

      if (!pending.has(computer)) {
        pending.set(computer, json('/api/battery/pairing', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
          body: JSON.stringify({ computerId: computer }),
        }).finally(() => pending.delete(computer)));
      }

      try {
        const result = await pending.get(computer);
        if (view !== currentView) return;
        if (!/^[a-f\d]{12}$/i.test(result.code) || !Number.isFinite(result.expiresAt)) throw new Error('Invalid pairing code');
        code.textContent = result.code.toUpperCase();
        status.textContent = `Код действует до ${shortTime.format(result.expiresAt)} по Москве.`;
        expiration = setTimeout(() => {
          code.textContent = '';
          status.textContent = 'Срок действия кода истёк.';
          retry.textContent = 'Создать новый код';
          retry.hidden = false;
        }, Math.max(0, result.expiresAt - Date.now()));
      } catch {
        if (view !== currentView) return;
        status.textContent = 'Не удалось создать код привязки.';
        retry.textContent = 'Повторить';
        retry.hidden = false;
      }
    }

    document.querySelectorAll('[data-battery-pair]').forEach(button => {
      button.addEventListener('click', () => {
        computerId = Number(button.dataset.batteryPair);
        title.textContent = `Привязка ноутбука №${computerId}`;
        dialog.showModal();
        issueCode();
      });
    });
    retry.addEventListener('click', issueCode);
    dialog.addEventListener('close', () => {
      view++;
      clearTimeout(expiration);
      code.textContent = '';
    });
  }

  function rentalOverview(overview) {
    const status = overview.querySelector('[data-overview-status]');
    const filters = overview.querySelector('[data-overview-filters]');
    const allButton = overview.querySelector('[data-overview-all]');
    const unpluggedButton = overview.querySelector('[data-overview-unplugged]');
    const activeList = overview.querySelector('[data-overview-active]');
    const lowList = overview.querySelector('[data-overview-low]');
    const activeEmpty = overview.querySelector('[data-overview-active-empty]');
    const lowEmpty = overview.querySelector('[data-overview-low-empty]');
    const coverage = overview.querySelector('[data-overview-coverage]');
    const template = document.getElementById('battery-overview-row');
    const recentForRental = ({ battery, startedAt }) => isFresh(battery) && battery.measuredAt >= startedAt;
    const unplugged = ({ battery }) => battery?.ac === false && battery.charging !== true;
    let last;
    let onlyUnplugged = false;

    function renderRows(list, rentals, active) {
      const focused = list.contains(document.activeElement) ? document.activeElement.href : null;
      const fragment = document.createDocumentFragment();
      let restoreFocus;
      for (const rental of rentals) {
        const row = template.content.firstElementChild.cloneNode(true);
        const { computerId, rentalId, name, battery } = rental;
        const link = row.querySelector('[data-overview-link]');
        link.href = `/story?lapid=${encodeURIComponent(computerId)}#battery-rental-${encodeURIComponent(rentalId)}`;
        if (link.href === focused) restoreFocus = link;
        const fresh = !active || recentForRental(rental);
        const percent = row.querySelector('[data-overview-percent]');
        percent.textContent = percentLabel(battery);
        const low = Number.isInteger(battery?.percent) && battery.percent < 10;
        percent.classList.add(!fresh ? 'text-slate-400' : low ? 'text-rose-300' : 'text-slate-100');
        row.querySelector('[data-overview-number]').textContent = `№${computerId}`;
        row.querySelector('[data-overview-name]').textContent = name || 'Пользователь неизвестен';
        row.querySelector('[data-overview-time]').textContent = active
          ? `На руках ${holdingTime(rental.startedAt)} · выдача ${stamp.format(rental.startedAt)}`
          : `Возврат · ${stamp.format(rental.returnedAt)}`;
        if (active) {
          const power = row.querySelector('[data-overview-power]');
          power.hidden = false;
          if (!battery) power.textContent = 'Нет замеров';
          else if (battery.measuredAt < rental.startedAt) power.textContent = `Замер до выдачи · ${stamp.format(battery.measuredAt)}`;
          else if (!fresh) power.textContent = `Последний замер · ${stamp.format(battery.measuredAt)}`;
          else if (unplugged(rental)) {
            power.classList.add('text-amber-200');
            power.textContent = 'Без питания от сети';
          } else if (battery.ac === false) power.textContent = 'Заряжается · источник питания неясен';
          else power.textContent = powerLabel(battery);
        }
        fragment.append(row);
      }
      list.replaceChildren(fragment);
      restoreFocus?.focus({ preventScroll: true });
    }

    function renderActive() {
      const { active } = last;
      const onBattery = active.filter(rental => recentForRental(rental) && unplugged(rental));
      const rows = onlyUnplugged ? onBattery : active;
      allButton.textContent = `Все (${active.length})`;
      allButton.setAttribute('aria-pressed', String(!onlyUnplugged));
      unpluggedButton.textContent = `Без питания от сети (${onBattery.length})`;
      unpluggedButton.setAttribute('aria-pressed', String(onlyUnplugged));
      activeEmpty.hidden = Boolean(rows.length);
      activeEmpty.textContent = onlyUnplugged ? 'Свежих замеров без питания от сети нет.' : 'Нет активных аренд.';
      renderRows(activeList, rows, true);
    }

    for (const button of [allButton, unpluggedButton]) {
      button.addEventListener('click', () => {
        onlyUnplugged = button === unpluggedButton;
        renderActive();
      });
    }

    poll(async () => {
      try {
        last = await json('/api/battery/rental-overview');
        const { lowReturns, returnCoverage } = last;
        renderActive();
        renderRows(lowList, lowReturns, false);
        filters.hidden = false;
        lowEmpty.hidden = Boolean(lowReturns.length);
        coverage.hidden = !returnCoverage;
        if (returnCoverage) coverage.textContent = `Свежие замеры · ${returnCoverage.measured} из ${returnCoverage.total} возвратов`;
        status.hidden = true;
      } catch {
        if (last?.active) renderActive();
        status.hidden = false;
        status.textContent = last ? 'Не удалось обновить сводку. Показаны последние доступные данные.' : 'Не удалось загрузить сводку.';
      }
    });
  }

  function chargePlot(canvas, samples) {
    const duration = samples.at(-1).measuredAt - samples[0].measuredAt;
    const axisTime = duration < 5 * 60_000 ? clockTime : duration < 24 * 60 * 60_000 ? shortTime : stamp;
    return new Chart(canvas, {
      type: 'line',
      data: {
        datasets: [{
          data: samples.map(sample => ({ x: sample.measuredAt, y: sample.percent })),
          borderColor: '#7ae0ff', backgroundColor: '#7ae0ff',
          borderWidth: 2, pointRadius: samples.length > 100 ? 0 : 2,
          spanGaps: false,
          segment: {
            borderColor: ({ p0, p1 }) => p1.parsed.x - p0.parsed.x > freshMs ? 'transparent' : '#7ae0ff',
          },
        }],
      },
      options: {
        animation: false,
        maintainAspectRatio: false,
        scales: {
          x: {
            type: 'linear',
            ticks: { color: '#cbd5e1', maxTicksLimit: 5, callback: value => axisTime.format(value) },
            grid: { color: '#1f2a3d' },
          },
          y: {
            min: 0, max: 100,
            ticks: { color: '#cbd5e1', stepSize: 25, callback: value => `${value}%` },
            grid: { color: '#1f2a3d' },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: {
            title: points => stamp.format(points[0].parsed.x),
            label: point => `${point.parsed.y}%`,
          } },
        },
      },
    });
  }

  function showSamples(row, samples, charts, truncated) {
    const status = row.querySelector('[data-sample-status]');
    status.hidden = samples.length && !truncated;
    status.textContent = samples.length ? `Показаны последние ${samples.length} замеров.` : 'Нет замеров за эту аренду.';
    if (!samples.length) return;

    const table = row.querySelector('[data-sample-table]');
    const body = table.querySelector('tbody');
    const fragment = document.createDocumentFragment();
    for (const sample of samples) {
      const line = document.createElement('tr');
      for (const value of [stamp.format(sample.measuredAt), percentLabel(sample), powerLabel(sample)]) {
        const cell = line.insertCell();
        cell.className = 'px-2 py-2 tabular-nums text-slate-200 sm:px-3';
        cell.textContent = value;
      }
      fragment.append(line);
    }
    body.replaceChildren(fragment);
    table.hidden = false;

    if (typeof Chart === 'function' && samples.filter(sample => Number.isInteger(sample.percent)).length >= 2) {
      const plot = row.querySelector('[data-sample-plot]');
      plot.hidden = false;
      charts.add(chargePlot(plot.querySelector('canvas'), samples));
    }
  }

  function rentalRow(rental, template, charts) {
    const row = template.content.firstElementChild.cloneNode(true);
    row.id = `battery-rental-${rental.id}`;
    const write = (name, value) => { row.querySelector(`[data-${name}]`).textContent = value; };
    const battery = rental.battery;
    const returned = battery?.returned;
    const active = Number(rental.timestop) === 0;
    const sampleCount = battery?.sampleCount ?? 0;
    const hasChargingData = (battery?.chargingSampleCount ?? sampleCount) > 0;
    write('renter', rental.name || 'Пользователь неизвестен');
    write('room', rental.kab === '' || rental.kab == null ? '' : `Кабинет ${rental.kab}`);
    write('start', rental.startf || '—');
    write('return', active ? 'Ещё в работе' : rental.stopf || '—');
    write('start-charge', percentLabel(battery?.start));
    write('return-charge', percentLabel(returned));
    write('comment', rental.komm || '');
    row.querySelector('[data-comment]').hidden = !rental.komm;

    if (!active) {
      const offset = row.querySelector('[data-return-offset]');
      offset.hidden = false;
      const returnedAt = battery?.returnedAt ?? Number(rental.timestop) * 1000;
      const beforeReturn = Math.floor((returnedAt - returned?.measuredAt) / 1000);
      if (!Number.isInteger(returned?.percent)) offset.textContent = 'Нет свежего замера';
      else if (beforeReturn > 0) offset.textContent = `Замер за ${beforeReturn} с до возврата`;
      else offset.textContent = `Замер ${stamp.format(returned.measuredAt)}`;
    }

    let charging = 'Нет данных о зарядке за аренду';
    if (battery?.charged) charging = 'Зарядка зафиксирована';
    else if (hasChargingData) charging = 'В доступных замерах зарядка не зафиксирована';
    write('charging-summary', charging);

    const unpluggedCount = battery?.unpluggedSampleCount;
    if (unpluggedCount > 0) {
      row.querySelector('[data-unplugged-summary]').hidden = false;
      write('unplugged-summary', `Замеров без питания от сети · ${unpluggedCount} из ${sampleCount}`);
    }
    const discharge = battery?.discharge;
    if (discharge) {
      row.querySelector('[data-discharge-rate]').hidden = false;
      write('discharge-rate', `Разряд от батареи · ${amount.format(discharge.percentPerHour)} п. п./ч (−${amount.format(discharge.dropPercent)} п. п. за ${amount.format(discharge.minutes)} мин)`);
    }

    if (sampleCount) {
      const details = row.querySelector('[data-sample-details]');
      const status = row.querySelector('[data-sample-status]');
      details.hidden = false;
      write('sample-label', `Замеры заряда (${sampleCount})`);
      let started = false;
      details.addEventListener('toggle', async () => {
        if (!details.open || started) return;
        started = true;
        status.textContent = 'Загружаем замеры…';
        try {
          const { samples, truncated } = await json(`/api/battery/history/${encodeURIComponent(rental.id)}`);
          if (row.isConnected) showSamples(row, samples, charts, truncated);
        } catch {
          status.hidden = false;
          status.textContent = 'Не удалось загрузить замеры. Сверните и снова раскройте список.';
          started = false;
        }
      });
    }
    return row;
  }

  function rentalHistory(list, currentCharge, updateCharge) {
    const select = document.getElementById('idlasp');
    const status = document.getElementById('battery-history-status');
    const template = document.getElementById('battery-rental-template');
    const average = document.querySelector('[data-history-average]');
    const charts = new Set();
    let request = 0;

    async function load(jumpTo) {
      const currentRequest = ++request;
      currentCharge.dataset.batteryDevice = select.value;
      currentCharge.hidden = false;
      updateCharge();
      for (const chart of charts) chart.destroy();
      charts.clear();
      list.replaceChildren();
      average.hidden = true;
      status.hidden = false;
      status.textContent = 'Загружаем историю…';
      try {
        const result = await json(`/getstory?lapid=${encodeURIComponent(select.value)}`);
        if (currentRequest !== request) return;
        const rentals = typeof result === 'string' ? JSON.parse(result) : result;
        const newestFirst = rentals.sort((a, b) => Number(b.timestart) - Number(a.timestart) || Number(b.id) - Number(a.id));
        const fragment = document.createDocumentFragment();
        let dischargeMinutes = 0;
        let dischargeDrop = 0;
        for (const rental of newestFirst) {
          fragment.append(rentalRow(rental, template, charts));
          const discharge = rental.battery?.discharge;
          if (discharge && discharge.minutes > 0) {
            dischargeMinutes += discharge.minutes;
            dischargeDrop += discharge.dropPercent;
          }
        }
        list.replaceChildren(fragment);
        if (dischargeMinutes > 0) {
          average.textContent = `Средний разряд от батареи по доступной истории · ${amount.format(dischargeDrop * 60 / dischargeMinutes)} п. п./ч`;
          average.hidden = false;
        }
        status.textContent = rentals.length ? '' : 'У этого устройства пока нет аренд.';
        status.hidden = Boolean(rentals.length);
        if (jumpTo) {
          const target = document.getElementById(jumpTo);
          const section = document.getElementById('battery-device-history');
          (list.contains(target) ? target : section).scrollIntoView({ block: 'start' });
        }
      } catch {
        if (currentRequest === request) status.textContent = 'Не удалось загрузить историю. Выберите устройство ещё раз.';
      }
    }

    select.addEventListener('change', () => {
      const url = new URL(location.href);
      url.searchParams.set('lapid', select.value);
      url.hash = 'battery-device-history';
      window.history.replaceState(null, '', url);
      load();
    });

    const initial = new URL(location.href);
    const computer = initial.searchParams.get('lapid');
    if (computer && [...select.options].some(option => option.value === computer)) {
      select.value = computer;
      load(initial.hash.slice(1));
    }
  }

  const search = document.getElementById('battery-device-search');
  if (search) searchDevices(search);
  const cards = document.querySelectorAll('[data-battery-device]');
  const updateCharge = cards.length ? liveBattery(cards) : null;
  const dialog = document.getElementById('battery-pairing');
  if (dialog) pairing(dialog);
  const overview = document.getElementById('battery-overview');
  if (overview) rentalOverview(overview);
  const historyList = document.getElementById('battery-history');
  if (historyList) rentalHistory(historyList, document.querySelector('[data-history-battery]'), updateCharge);
})();

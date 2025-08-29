// =========================
// FILE: Code.gs
// Google Forms Add-on: Produkt-Notifier
// Funktion: Abhängig von der Produktauswahl wird beim Absenden eine E-Mail
//           an den zuständigen Produktverantwortlichen gesendet.
// Konfiguration im Add-on (CardService). Platzhalter werden automatisch
//           aus den Formularfragen erzeugt.
// =========================

/** @onlyCurrentDoc */

/** @typedef {{
 *   productQuestionId: string,
 *   productOwnerMap: {[option:string]: string},
 *   cc?: string,
 *   subjectTemplate: string,
 *   bodyTemplate: string,
 *   itemIdToPlaceholder: {[itemId:string]: string}
 * }} Config
 */

const PN_CONST = Object.freeze({
  PROP_KEY: 'PN_CONFIG_V1',
  NOTIF_OK: '✅ Gespeichert',
  NOTIF_ERR: 'Fehler – Details in der Konsole ansehen',
});

/** Einstiegskarte (Homepage) für das Forms-Add-on */
function showHomepage(e) {
  return buildConfigCard_();
}

/** Menü-Eintrag (optional für lokale Tests im Editor) */
function onOpen() {
  // Für Forms-Editor gibt es kein klassisches Menü; bleibt leer.
}

// =========================
// Konfig-Card (CardService)
// =========================

/** Baut die Konfigurations-Karte */
function buildConfigCard_() {
  const form = FormApp.getActiveForm();
  if (!form) {
    return CardService.newCardBuilder()
      .setHeader(CardService.newCardHeader().setTitle('Produkt-Notifier'))
      .addSection(CardService.newCardSection().addWidget(
        CardService.newTextParagraph().setText('Kein Formular-Kontext gefunden.')
      ))
      .build();
  }

  const cfg = getConfig_();
  const builder = CardService.newCardBuilder();
  builder.setHeader(CardService.newCardHeader().setTitle('Produkt-Notifier'));

  // Abschnitt: Produktfrage auswählen
  const productSection = CardService.newCardSection().setHeader('Produktfrage');
  const productSelect = CardService.newSelectionInput()
    .setTitle('Wählen Sie die Frage, in der genau EIN Produkt gewählt wird')
    .setType(CardService.SelectionInputType.DROPDOWN)
    .setFieldName('productQuestionId');

  const productItems = getProductItems_(form);
  if (productItems.length === 0) {
    productSection.addWidget(
      CardService.newTextParagraph().setText('Hinweis: Es werden nur Multiple-Choice- und Dropdown-Fragen angeboten.')
    );
  }

  productItems.forEach(it => {
    const idStr = String(it.getId());
    productSelect.addItem(it.getTitle(), idStr, !!(cfg && cfg.productQuestionId === idStr));
  });

  productSection.addWidget(productSelect);
  productSection.addWidget(
    CardService.newTextButton()
      .setText('Optionen laden / aktualisieren')
      .setOnClickAction(CardService.newAction()
        .setFunctionName('actionLoadOptions')
        .setParameters({}))
  );

  builder.addSection(productSection);

  // Abschnitt: Zuordnung Option → Empfänger
  const mappingSection = CardService.newCardSection().setHeader('Empfänger je Produkt');
  const options = tryGetOptionsFromSelected_(form, cfg && cfg.productQuestionId);

  if (options.length > 0) {
    options.forEach(opt => {
      const key = 'owner__' + Utilities.base64Encode(opt);
      const prefill = (cfg && cfg.productOwnerMap && cfg.productOwnerMap[opt]) || '';
      mappingSection.addWidget(
        CardService.newTextInput()
          .setTitle('Empfänger für: ' + opt)
          .setFieldName(key)
          .setValue(prefill)
      );
    });
  } else {
    mappingSection.addWidget(CardService.newTextParagraph().setText('Wählen Sie oben die Produktfrage und klicken Sie auf „Optionen laden“.'));
  }

  // CC
  mappingSection.addWidget(
    CardService.newTextInput()
      .setTitle('CC (optional, mehrere mit Komma)')
      .setFieldName('cc')
      .setValue((cfg && cfg.cc) || '')
  );

  builder.addSection(mappingSection);

  // Abschnitt: Vorlagen (Platzhalter)
  const placeholders = getAvailablePlaceholdersForDisplay_(form, cfg);
  const phText = placeholders.length ? placeholders.map(p => '`' + p + '`').join(' · ') : 'Wird nach Speichern erzeugt';

  const tplSection = CardService.newCardSection().setHeader('E-Mail-Vorlagen');
  tplSection.addWidget(CardService.newTextParagraph().setText('Verfügbare Platzhalter: ' + phText));
  tplSection.addWidget(
    CardService.newTextInput()
      .setTitle('Betreff-Vorlage')
      .setFieldName('subjectTemplate')
      .setValue((cfg && cfg.subjectTemplate) || 'Neue Anfrage zu {{produkt}}')
  );
  tplSection.addWidget(
    CardService.newTextInput()
      .setTitle('Body-Vorlage (Plaintext; Zeilenumbrüche werden als <br> gesendet)')
      .setFieldName('bodyTemplate')
      .setMultiline(true)
      .setValue((cfg && cfg.bodyTemplate) || 'Formular eingegangen am {{zeitstempel}}\nProdukt: {{produkt}}\n{{alle_antworten}}')
  );

  // Buttons
  const saveAction = CardService.newAction().setFunctionName('actionSaveConfig');
  const ensureTrigAction = CardService.newAction().setFunctionName('actionEnsureTrigger');

  tplSection.addWidget(
    CardService.newButtonSet()
      .addButton(CardService.newTextButton().setText('Speichern').setOnClickAction(saveAction))
      .addButton(CardService.newTextButton().setText('Trigger aktivieren/prüfen').setOnClickAction(ensureTrigAction))
  );

  builder.addSection(tplSection);

  return builder.build();
}

/** Lädt Optionen der gewählten Produktfrage und rendert Karte neu */
function actionLoadOptions(e) {
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(buildConfigCard_()))
    .build();
}

/** Speichert Konfiguration */
function actionSaveConfig(e) {
  try {
    const form = FormApp.getActiveForm();
    const inputs = readInputs_(e);

    /** @type {Config} */
    const cfg = {
      productQuestionId: inputs.productQuestionId || '',
      productOwnerMap: {},
      cc: (inputs.cc || '').trim(),
      subjectTemplate: (inputs.subjectTemplate || '').trim(),
      bodyTemplate: (inputs.bodyTemplate || '').trim(),
      itemIdToPlaceholder: {},
    };

    // Mapping sammeln
    const productOptions = tryGetOptionsFromSelected_(form, cfg.productQuestionId);
    productOptions.forEach(opt => {
      const key = 'owner__' + Utilities.base64Encode(opt);
      const email = (inputs[key] || '').trim();
      if (email) {
        if (!isValidEmailList_(email)) {
          throw new Error('Ungültige E-Mail-Adresse(n) für Option: ' + opt);
        }
        cfg.productOwnerMap[opt] = email;
      }
    });

    // Platzhalter aus Fragen generieren (stabil über Item-IDs)
    cfg.itemIdToPlaceholder = buildPlaceholderMap_(form);

    // Persistenz
    setConfig_(cfg);

    // Hinweis
    const notif = CardService.newNotification().setText(PN_CONST.NOTIF_OK);
    return CardService.newActionResponseBuilder()
      .setNotification(notif)
      .setNavigation(CardService.newNavigation().updateCard(buildConfigCard_()))
      .build();
  } catch (err) {
    console.error(err);
    const notif = CardService.newNotification().setText(PN_CONST.NOTIF_ERR);
    return CardService.newActionResponseBuilder().setNotification(notif).build();
  }
}

/** Richtet den Submit-Trigger ein (idempotent) */
function actionEnsureTrigger(e) {
  try {
    ensureSubmitTrigger_();
    const notif = CardService.newNotification().setText('Trigger ist aktiv.');
    return CardService.newActionResponseBuilder().setNotification(notif).build();
  } catch (err) {
    console.error(err);
    const notif = CardService.newNotification().setText(PN_CONST.NOTIF_ERR);
    return CardService.newActionResponseBuilder().setNotification(notif).build();
  }
}

// =========================
// Submit-Handler
// =========================

/** Installierbarer Trigger: Bei Form-Submit ausführen */
function onFormSubmit(e) {
  try {
    const form = FormApp.getActiveForm();
    const cfg = getConfig_();
    if (!cfg || !cfg.productQuestionId) {
      console.log('Keine Konfiguration vorhanden – Versand übersprungen.');
      return;
    }

    const response = e && e.response ? e.response : null;
    if (!response) {
      console.log('Kein Response-Objekt – Versand übersprungen.');
      return;
    }

    // Produkt ermitteln
    const itemResponses = response.getItemResponses();
    const productIR = itemResponses.find(ir => String(ir.getItem().getId()) === String(cfg.productQuestionId));
    if (!productIR) {
      console.log('Produktfrage nicht in Response – Versand übersprungen.');
      return;
    }

    const selectedProduct = normalizeResponseValue_(productIR.getResponse());
    const to = (cfg.productOwnerMap && cfg.productOwnerMap[selectedProduct]) || '';
    if (!to) {
      console.log('Kein Empfänger für Produkt: ' + selectedProduct);
      return;
    }

    // Daten für Platzhalter aufbauen
    const data = buildTemplateData_(response, cfg, selectedProduct);

    // Rendern
    const subject = renderTemplate_(cfg.subjectTemplate, data);
    const bodyPlain = renderTemplate_(cfg.bodyTemplate, data);
    const htmlBody = '<div>' + escapeHtml_(bodyPlain).replace(/\n/g, '<br>') + '</div>';

    const mailOpts = {
      to: to,
      subject: subject,
      htmlBody: htmlBody,
    };

    const cc = (cfg.cc || '').trim();
    if (cc) mailOpts.cc = cc;

    if (data.respondent_email) {
      mailOpts.replyTo = data.respondent_email;
    }

    MailApp.sendEmail(mailOpts);
  } catch (err) {
    console.error(err);
  }
}

// =========================
// Hilfsfunktionen: Config & Trigger
// =========================

/** @return {Config|null} */
function getConfig_() {
  const prop = PropertiesService.getDocumentProperties().getProperty(PN_CONST.PROP_KEY);
  if (!prop) return null;
  try {
    return /** @type {Config} */(JSON.parse(prop));
  } catch (_) {
    return null;
  }
}

/** @param {Config} cfg */
function setConfig_(cfg) {
  PropertiesService.getDocumentProperties().setProperty(PN_CONST.PROP_KEY, JSON.stringify(cfg));
}

function ensureSubmitTrigger_() {
  const form = FormApp.getActiveForm();
  const triggers = ScriptApp.getProjectTriggers();
  const exists = triggers.some(t => t.getEventType() === ScriptApp.EventType.ON_FORM_SUBMIT);
  if (!exists) {
    ScriptApp.newTrigger('onFormSubmit').forForm(form).onFormSubmit().create();
  }
}

// =========================
// Hilfsfunktionen: Formular/Platzhalter
// =========================

/** Liefert alle geeigneten Fragen (MC/Dropdown) als Items */
function getProductItems_(form) {
  const items = [];
  items.push.apply(items, form.getItems(FormApp.ItemType.MULTIPLE_CHOICE));
  items.push.apply(items, form.getItems(FormApp.ItemType.LIST));
  return items;
}

/**
 * Liest Optionen (Choice-Werte) für ausgewählte Produktfrage
 * @param {GoogleAppsScript.Forms.Form} form
 * @param {string} productQuestionId
 * @return {string[]}
 */
function tryGetOptionsFromSelected_(form, productQuestionId) {
  if (!productQuestionId) return [];
  const idNum = Number(productQuestionId);
  const item = form.getItems().find(it => Number(it.getId()) === idNum);
  if (!item) return [];
  switch (item.getType()) {
    case FormApp.ItemType.MULTIPLE_CHOICE:
      return item.asMultipleChoiceItem().getChoices().map(c => c.getValue());
    case FormApp.ItemType.LIST:
      return item.asListItem().getChoices().map(c => c.getValue());
    default:
      return [];
  }
}

/** Erzeugt Map: Item-ID → Platzhalter (slug) */
function buildPlaceholderMap_(form) {
  const map = /** @type {{[id:string]: string}} */({});
  const used = new Set();
  form.getItems().forEach(it => {
    const id = String(it.getId());
    const base = slugify_(it.getTitle());
    let slug = base || ('feld_' + id);
    let i = 2;
    while (used.has(slug)) {
      slug = base + '_' + i;
      i++;
    }
    used.add(slug);
    map[id] = slug;
  });
  // Zusätzliche Meta-Platzhalter
  map['__produkt__'] = 'produkt';
  map['__timestamp__'] = 'zeitstempel';
  map['__respondent__'] = 'respondent_email';
  map['__all__'] = 'alle_antworten';
  return map;
}

/** Liste der anzeigbaren Platzhalter für die UI */
function getAvailablePlaceholdersForDisplay_(form, cfg) {
  const m = (cfg && cfg.itemIdToPlaceholder) || buildPlaceholderMap_(form);
  const uniq = new Set(Object.keys(m).map(k => m[k]));
  // Reihenfolge etwas sinnvoll sortieren
  const order = [];
  ['produkt', 'zeitstempel', 'respondent_email', 'alle_antworten'].forEach(k => uniq.has(k) && order.push(k));
  Array.from(uniq).sort().forEach(k => { if (!order.includes(k)) order.push(k); });
  return order.map(k => '{{' + k + '}}');
}

/** Baut Daten-Objekt für das Rendern */
function buildTemplateData_(response, cfg, selectedProduct) {
  const data = /** @type {{[k:string]: string}} */({});
  data['produkt'] = selectedProduct;
  data['zeitstempel'] = response.getTimestamp().toISOString();
  if (typeof response.getRespondentEmail === 'function') {
    const em = response.getRespondentEmail();
    if (em) data['respondent_email'] = em;
  }

  const idToKey = cfg.itemIdToPlaceholder || {};
  const rows = [];
  response.getItemResponses().forEach(ir => {
    const id = String(ir.getItem().getId());
    const key = idToKey[id] || slugify_(ir.getItem().getTitle());
    const value = normalizeResponseValue_(ir.getResponse());
    data[key] = value;
    rows.push(ir.getItem().getTitle() + ': ' + value);
  });
  data['alle_antworten'] = rows.join('\n');
  return data;
}

/** Normalisiert Antwortwerte zu String */
function normalizeResponseValue_(val) {
  if (val == null) return '';
  if (Array.isArray(val)) return val.join(', ');
  return String(val);
}

// =========================
// Hilfsfunktionen: Rendering & Utils
// =========================

/** Ersetzt {{platzhalter}} im Template durch Werte aus data */
function renderTemplate_(template, data) {
  if (!template) return '';
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, function(_, key){
    return Object.prototype.hasOwnProperty.call(data, key) ? String(data[key]) : '';
  });
}

function slugify_(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function escapeHtml_(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidEmailList_(s) {
  const emails = s.split(',').map(x => x.trim()).filter(Boolean);
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emails.every(e => re.test(e));
}

/** Liest CardService-FormInputs bequem aus */
function readInputs_(e) {
  const out = {};
  const fi = e && e.commonEventObject && e.commonEventObject.formInputs;
  if (!fi) return out;
  Object.keys(fi).forEach(name => {
    const v = fi[name];
    if (v && v.stringInputs && v.stringInputs.value && v.stringInputs.value.length > 0) {
      out[name] = v.stringInputs.value[0];
    }
  });
  return out;
}

const Database = require('better-sqlite3');
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

dotenv.config({
  path: path.resolve(process.cwd(), '.env'),
  quiet: true,
});

const CDBS_DIR = path.resolve(process.cwd(), 'cdbs');

function getAllCdbFiles(dirPath) {
    if (!fs.existsSync(dirPath)) return [];

    let results = [];
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            results = results.concat(getAllCdbFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith('.cdb')) {
            results.push({
                filename: entry.name,
                fullPath: fullPath
            });
        }
    }
    return results;
}

const cdbFiles = getAllCdbFiles(CDBS_DIR);

if (cdbFiles.length === 0) {
    console.error("No .cdb files found in ./cdbs directory!");
    process.exit(1);
}

function findDBItem(searchTerm = 'Blue-Eyes White Dragon') {
    try {
        const pattern = `%${searchTerm.trim().replace(/\s+/g, '%')}%`;
        const sql = `
            SELECT 
                id, 
                name, 
                CASE 
                    WHEN INSTR(name, '(') > 0 THEN RTRIM(SUBSTR(name, 1, INSTR(name, '(') - 1))
                    ELSE name 
                END AS refinedName
            FROM texts 
            WHERE name LIKE ?
        `;
        const allResults = [];
        for (const cdb of cdbFiles) {
            const tempDb = new Database(cdb.fullPath, { readonly: true });
            const rows = tempDb.prepare(sql).all(pattern);
            tempDb.close();
            allResults.push(...rows);
        }
        return allResults;
    } catch (error) {
        console.error('Error while running the query:', error.message);
    }
}

/**
 * Parses a date like "December 4th, 2026" into a Date (UTC midnight).
 * @param {string} dateStr
 * @returns {Date | null}
 */
function parseDateText(dateStr) {
    if (!dateStr) return null;
    // Remove ordinal suffixes like th, st, nd, rd (e.g. 5th -> 5)
    const cleaned = dateStr.replace(/(\d+)(st|nd|rd|th)/i, '$1');
    const d = new Date(`${cleaned} UTC`); // parse as UTC to avoid timezone shifts
    return isNaN(d.getTime()) ? null : d;
}

/**
 * @param {Date} d
 * @returns {string} YYYY-MM-DD (UTC)
 */
function toDateKey(d) {
    return d.toISOString().slice(0, 10);
}

/**
 * @param {string} dateStr
 * @returns {string}
 */
function parseAndFormatDate(dateStr) {
    const d = parseDateText(dateStr);
    return d ? toDateKey(d) : 'MasterDuel';
}

const SELECTED_SELECTOR = 'div.selectedItem div.selection';
const INPUT_SELECTOR = 'div.selectContainer input[type="text"]';
const OPTION_SELECTOR = '.listContainer .item, .svelte-select-list .item, [role="option"]';

/**
 * Opens the "Updates" dropdown: first with a click, then with the keyboard.
 * @param {import('puppeteer').Page} page
 */
async function openDropdown(page) {
    await page.click(SELECTED_SELECTOR);
    try {
        await page.waitForSelector(OPTION_SELECTOR, { timeout: 3000 });
        return;
    } catch {}

    await page.focus(INPUT_SELECTOR);
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector(OPTION_SELECTOR, { timeout: 5000 });
}

/**
 * Logs the dropdown markup and saves a screenshot to help fix OPTION_SELECTOR.
 * @param {import('puppeteer').Page} page
 */
async function dumpDropdownDebug(page) {
    try {
        const html = await page.$eval(
            'div.selectContainer',
            el => (el.parentElement ?? el).outerHTML
        );
        console.error('--- dropdown HTML (first 4000 chars) ---');
        console.error(html.slice(0, 4000));
        await page.screenshot({ path: 'debug-dropdown.png', fullPage: true });
        console.error('Screenshot saved to debug-dropdown.png');
    } catch (e) {
        console.error('Could not dump dropdown debug info:', e.message);
    }
}

/**
 * Reads the dates of the dropdown and returns the latest one that is today or earlier.
 * The dropdown is only read, never changed.
 * @param {import('puppeteer').Page} page
 * @param {string} todayKey YYYY-MM-DD
 * @returns {Promise<{ text: string; key: string }>}
 */
async function findCurrentListDate(page, todayKey) {
    let texts;
    try {
        await openDropdown(page);
        texts = await page.$$eval(OPTION_SELECTOR, els => els.map(el => el.textContent.trim()));
        await page.keyboard.press('Escape'); // close the dropdown again
    } catch (error) {
        await dumpDropdownDebug(page);
        throw error;
    }
    let best = null;
    for (const text of texts) {
        const date = parseDateText(text);
        if (!date) continue;
        const key = toDateKey(date);
        if (key > todayKey) continue; // upcoming list, skip
        if (!best || key > best.key) best = { text, key };
    }
    if (!best) {
        throw new Error('No banlist found with a date <= today.');
    }
    return best;
}

function normalizeName(name) {
    return name
        .replace(/[^a-zA-Z0-9]/g, '')
        .toLowerCase();
}

/**
 * Undoes the changes of the "Previously / New Status" table: every card leaves its
 * new status and goes back to its previous one (null = not limited).
 * Limit values: 0 = forbidden, 1 = limited, 2 = semi-limited.
 * @param {{ forbidden: string[]; limited: string[]; semiLimited: string[]; }} banlist
 * @param {{ name: string; previous: number | null; current: number | null }[]} changes
 */
function revertChanges(banlist, changes) {
    const lists = [banlist.forbidden, banlist.limited, banlist.semiLimited];
    for (const { name, previous, current } of changes) {
        const target = normalizeName(name);
        if (current !== null) {
            const index = lists[current].findIndex(n => normalizeName(n) === target);
            if (index !== -1) lists[current].splice(index, 1);
        }
        if (previous !== null && !lists[previous].some(n => normalizeName(n) === target)) {
            lists[previous].push(name);
        }
    }
    return banlist;
}

/**
 * Scrapes the page. The card lists shown always belong to the latest list; if that list
 * is not in effect yet (date in the future), its changes are reverted to get the current one.
 * The Master Duel tab has an "Updates" dropdown and a changes table. The TCG / OCG tabs have
 * neither: with requireDate = false a page without dropdown is returned as is (rawDateText = '').
 * @param {import('puppeteer').Page} page
 * @param {Date} [now]
 * @param {{ requireDate?: boolean }} [options]
 * @returns {Promise<{ rawDateText: string; forbidden: string[]; limited: string[]; semiLimited: string[]; }>}
 */
async function scrapePage(page, now = new Date(), { requireDate = true } = {}) {
    const todayKey = toDateKey(now);

    if (requireDate) await page.waitForSelector(SELECTED_SELECTOR);
    // Cards are rendered asynchronously ("Loading..." placeholders)
    await page.waitForFunction(
        () => !document.body.innerText.includes('Loading...'),
        { timeout: 15000 }
    ).catch(() => {});

    const scraped = await page.evaluate(() => {
        const dateEl = document.querySelector('div.selectedItem div.selection') || document.querySelector('#aria-selection');
        let rawDateText = dateEl ? dateEl.textContent.trim() : '';
        if (rawDateText.startsWith('Option ')) {
            rawDateText = rawDateText.replace('Option ', '').replace(', selected.', '').trim();
        }
        const mainElement = document.querySelector('body > div > main > div');
        if (!mainElement) return null;

        const children = Array.from(mainElement.children);
        const sections = [[], [], []];
        const expected = [null, null, null]; // "--numCards" of each card grid
        let currentSectionIndex = -1;
        for (const el of children) {
            if (el.tagName === 'H3') {
                currentSectionIndex++;
            }
            if (el.tagName === 'DIV' && currentSectionIndex >= 0 && currentSectionIndex < 3) {
                const numCards = parseInt(el.style.getPropertyValue('--numCards'), 10);
                if (Number.isFinite(numCards)) expected[currentSectionIndex] = (expected[currentSectionIndex] ?? 0) + numCards;
                const cardLinks = el.querySelectorAll('a[href^="/cards/"]');
                cardLinks.forEach(link => {
                    const href = link.getAttribute('href');
                    const rawName = href.replace('/cards/', '');
                    sections[currentSectionIndex].push(decodeURIComponent(rawName));
                });
            }
        }

        // "Card | Previously | New Status" table (not the history table)
        const changes = [];
        const table = Array.from(document.querySelectorAll('table'))
            .find(t => /previously/i.test(t.tHead ? t.tHead.textContent : ''));
        if (table) {
            // null = no status ("—"), 0/1/2 = forbidden/limited/semi-limited, undefined = unknown icon
            const toLimit = cell => {
                const img = cell ? cell.querySelector('img') : null;
                if (!img) return null;
                const alt = (img.getAttribute('alt') || '').toLowerCase();
                if (alt.includes('forbidden')) return 0;
                if (alt.includes('1')) return 1;
                if (alt.includes('2') || alt.includes('semi')) return 2;
                return undefined;
            };
            for (const row of table.querySelectorAll('tbody tr')) {
                const cells = row.querySelectorAll('td');
                const link = cells[0] ? cells[0].querySelector('a[href^="/cards/"]') : null;
                if (!link || cells.length < 3) continue;
                changes.push({
                    name: decodeURIComponent(link.getAttribute('href').replace('/cards/', '')),
                    previous: toLimit(cells[1]),
                    current: toLimit(cells[2]),
                });
            }
        }

        return {
            rawDateText,
            forbidden: sections[0],
            limited: sections[1],
            semiLimited: sections[2],
            expected,
            changes,
        };
    });
    if (!scraped) {
        throw new Error("Unable to target the main container.");
    }

    const { changes, expected, ...banlist } = scraped;

    // Warn if a card grid seems incomplete (e.g. cards rendered lazily)
    [['forbidden', 0], ['limited', 1], ['semiLimited', 2]].forEach(([key, i]) => {
        const found = new Set(banlist[key].map(normalizeName)).size;
        if (expected[i] !== null && expected[i] !== found) {
            console.warn(`Warning: "${key}" shows ${expected[i]} cards but ${found} were found`);
        }
    });

    if (!banlist.rawDateText && !requireDate) return banlist; // no dropdown: nothing to revert
    const selectedDate = parseDateText(banlist.rawDateText);
    if (!selectedDate) {
        throw new Error(`Unable to parse the date of the displayed list: "${banlist.rawDateText}"`);
    }

    // The displayed list is already in effect
    if (toDateKey(selectedDate) <= todayKey) return banlist;

    // The displayed list is for a later date: go back to the one in effect
    if (changes.length === 0) {
        throw new Error(`The list of ${toDateKey(selectedDate)} is not in effect yet but its changes table could not be read.`);
    }
    if (changes.some(c => c.previous === undefined || c.current === undefined)) {
        throw new Error('Unrecognised status icon in the changes table.');
    }
    const current = await findCurrentListDate(page, todayKey);
    revertChanges(banlist, changes);
    banlist.rawDateText = current.text;
    console.log(`List of ${toDateKey(selectedDate)} is not in effect yet: reverted ${changes.length} changes to get the list of ${current.key}`);
    return banlist;
}

/**
 * Logs the markup around the "Master Duel" tab to help fix the tab lookup.
 * @param {import('puppeteer').Page} page
 */
async function dumpTabsDebug(page) {
    try {
        const html = await page.evaluate(() => {
            const own = el => Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
            const el = Array.from(document.querySelectorAll('body *')).find(e => own(e) === 'Master Duel');
            if (!el) return 'No element with the text "Master Duel" found';
            const box = el.parentElement?.parentElement?.parentElement ?? el;
            return box.outerHTML.slice(0, 4000);
        });
        console.error('--- tabs HTML (first 4000 chars) ---');
        console.error(html);
    } catch (e) {
        console.error('Could not dump tabs debug info:', e.message);
    }
}

/**
 * Hrefs of every card shown on the page, joined: changes when the displayed lists change.
 * @param {import('puppeteer').Page} page
 * @returns {Promise<string>}
 */
function cardSignature(page) {
    return page.evaluate(() =>
        Array.from(document.querySelectorAll('main a[href^="/cards/"]'))
            .map(a => a.getAttribute('href'))
            .join('|')
    );
}

/**
 * Logs what the page looks like, to understand a tab that does not switch.
 * @param {import('puppeteer').Page} page
 */
async function dumpPageState(page) {
    try {
        const state = await page.evaluate(() => {
            const main = document.querySelector('main') ?? document.body;
            return {
                cardLinks: main.querySelectorAll('a[href^="/cards/"]').length,
                loadingPlaceholders: (main.innerText.match(/Loading\.\.\./g) ?? []).length,
                activeTab: (document.querySelector('.tabs .is-active, [aria-selected="true"], .is-active')?.textContent ?? '').trim(),
                text: main.innerText.slice(0, 300),
            };
        });
        console.error('--- page state ---');
        console.error(JSON.stringify(state, null, 2));
        await page.screenshot({ path: 'debug-tab.png', fullPage: false });
        console.error('Screenshot saved to debug-tab.png');
    } catch (e) {
        console.error('Could not dump page state:', e.message);
    }
}

/**
 * Clicks the "TCG" / "OCG" / ... tab (the one sitting next to the "Master Duel" tab),
 * waits until the displayed cards change, then until they stop changing.
 * It does not wait for "Loading..." texts to disappear: some may never do.
 * @param {import('puppeteer').Page} page
 * @param {string} label
 */
async function switchTab(page, label) {
    const before = await cardSignature(page);
    const handle = await page.evaluateHandle(label => {
        const own = el => Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
        const all = Array.from(document.querySelectorAll('body *'));
        const has = (root, text) => Array.from(root.querySelectorAll('*')).some(el => own(el) === text);
        for (const anchor of all.filter(el => own(el) === 'Master Duel')) {
            let root = anchor.parentElement;
            for (let depth = 0; root && depth < 5; depth++, root = root.parentElement) {
                if (has(root, 'TCG') && has(root, 'OCG')) {
                    return Array.from(root.querySelectorAll('*')).find(el => own(el) === label) ?? null;
                }
            }
        }
        return null;
    }, label);
    const tab = handle.asElement();
    if (!tab) {
        await dumpTabsDebug(page);
        throw new Error(`Tab "${label}" not found`);
    }
    await tab.click();
    const clickedAt = Date.now();

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const STABLE_MS = 1000;
    const deadline = clickedAt + 30000;
    let last = before;
    let stableSince = 0;
    let retried = false;
    while (Date.now() < deadline) {
        const current = await cardSignature(page);
        if (current !== before && current !== '') {
            if (current === last) {
                if (Date.now() - stableSince >= STABLE_MS) return; // new cards, no longer changing
            } else {
                last = current;
                stableSince = Date.now();
            }
        } else if (!retried && Date.now() - clickedAt > 8000) {
            // The real click may have been intercepted (overlay, ad...): click through the DOM
            retried = true;
            await tab.evaluate(el => el.click()).catch(() => {});
        }
        await sleep(250);
    }
    await dumpPageState(page);
    throw new Error(`Tab "${label}" did not change the displayed cards`);
}

/**
 * Scrapes the Master Duel list (default tab), then the TCG and OCG ones.
 * A failing TCG/OCG tab is logged and left out (undefined); Master Duel failing throws.
 * @param {import('puppeteer').Page} page
 * @param {Date} [now]
 */
async function crawlAll(page, now = new Date()) {
    const result = { masterDuel: await scrapePage(page, now), tcg: undefined, ocg: undefined };
    for (const [key, label] of [['tcg', 'TCG'], ['ocg', 'OCG']]) {
        try {
            await switchTab(page, label);
            result[key] = await scrapePage(page, now, { requireDate: false });
            console.log(`${label} list scraped`);
        } catch (error) {
            console.error(`Error while crawling the ${label} list:`, error.message);
        }
    }
    return result;
}

/**
 * Keeps the cards restricted in ALL the given lists, each with the least restrictive
 * status found (0 forbidden < 1 limited < 2 semi-limited). A card missing from one list
 * is unlimited there, so it is unlimited in the result as well and is left out.
 * @param {{ forbidden: string[]; limited: string[]; semiLimited: string[]; }[]} banlists
 * @returns {{ forbidden: string[]; limited: string[]; semiLimited: string[]; }}
 */
function mergeLeastRestricted(banlists) {
    const toMap = banlist => {
        const map = new Map();
        [banlist.forbidden, banlist.limited, banlist.semiLimited].forEach((names, limit) => {
            for (const name of names) {
                const key = normalizeName(name);
                if (!map.has(key)) map.set(key, { name, limit });
            }
        });
        return map;
    };
    const maps = banlists.map(toMap);
    const merged = { forbidden: [], limited: [], semiLimited: [] };
    const buckets = [merged.forbidden, merged.limited, merged.semiLimited];
    for (const [key, { name }] of maps[0]) {
        if (!maps.every(map => map.has(key))) continue;
        const limit = Math.max(...maps.map(map => map.get(key).limit));
        buckets[limit].push(name);
    }
    return merged;
}

/**
 * 
 * @returns {Promise<{ masterDuel: Banlist; tcg?: Banlist; ocg?: Banlist; } | undefined>}
 * where Banlist = { rawDateText: string; forbidden: string[]; limited: string[]; semiLimited: string[]; }
 */
async function crawlBanlists() {
    if(!process.env.MASTER_DUEL_LIST_LINK) {
        console.error("no `MASTER_DUEL_LIST_LINK` found");
        process.exit(1);
    }
    const browser = await puppeteer.launch({
        headless: "new",
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu'
        ]
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    try {
        await page.goto(process.env.MASTER_DUEL_LIST_LINK, { waitUntil: 'networkidle2', timeout: 60 * 60000 });
        return await crawlAll(page);
    } catch (error) {
        console.error('Error while crawling:', error.message);
    } finally {
        await browser.close();
    }
}

const NOT_FOUND_LOG = process.env.NOT_FOUND_LOG ?? 'logs/not-found-cards.json';
const MAX_NOT_FOUND_DISPLAYED = 20;

/**
 * @typedef {{ name: string; status: string; limit: number; reason: 'no-match' | 'no-exact-match'; candidates: { id: number; name: string }[] }} NotFoundCard
 */

/**
 * 
 * @param {string[]} mdDocument 
 * @param {string} listLabel 
 * @param {string[]} currentList 
 * @param {number} limit 
 * @param {NotFoundCard[]} notFound receives the cards that could not be found in the databases
 */
function pushToDocument(mdDocument, listLabel, currentList, limit, notFound) {
    if(currentList.length > 0) {
        mdDocument.push(listLabel);
        const status = listLabel.replace(/^#/, '');
        for(const cardName of currentList) {
            const cards = findDBItem(cardName);
            if(cards && cards.length > 0) {
                const targetNormalized = normalizeName(cardName);
                const correctCards = cards.filter(card => 
                    normalizeName(card.refinedName) === targetNormalized ||
                    normalizeName(card.name) === targetNormalized
                );
                if(correctCards.length === 0) {
                    // Something looks similar in the databases, but no exact name
                    notFound.push({
                        name: cardName,
                        status,
                        limit,
                        reason: 'no-exact-match',
                        candidates: cards.slice(0, 5).map(card => ({ id: card.id, name: card.name })),
                    });
                } else {
                    const idSet = new Set();
                    correctCards.sort((a, b) => Number(a.id) - Number(b.id));
                    correctCards.forEach(card => {
                        if(idSet.has(card.id)) return;
                        mdDocument.push(`${card.id} ${limit} --${card.refinedName}`);
                        idSet.add(card.id);
                    });
                }
            } else {
                notFound.push({ name: cardName, status, limit, reason: 'no-match', candidates: [] });
            }
        }
    }
}

/**
 * Writes the banlist and returns the cards that could not be found in the databases.
 * @param {{ forbidden: string[]; limited: string[]; semiLimited: string[]; }} banlist 
 * @param {string} date 
 * @param {string} output 
 * @param {string} banlistName 
 * @returns {{ banlistName: string; date: string; output: string; notFound: NotFoundCard[] }}
 */
function generateBanlist(banlist, date, output, banlistName) {
    /** @type {NotFoundCard[]} */
    const notFound = [];
    if(banlist.forbidden.length + banlist.limited.length + banlist.semiLimited.length > 0) {
        const mdDocument = [
            `#[${date} ${banlistName}]`, 
            `!${date} ${banlistName}`
        ];
        pushToDocument(mdDocument, '#Forbidden', banlist.forbidden, 0, notFound);
        pushToDocument(mdDocument, '#Limited', banlist.limited, 1, notFound);
        pushToDocument(mdDocument, '#Semi-limited', banlist.semiLimited, 2, notFound);
        const outputPath = path.resolve(process.cwd(), output);
        fs.writeFileSync(outputPath, mdDocument.join('\n'), 'utf-8');
        reportNotFound(banlistName, notFound);
        return { banlistName, date, output, notFound };
    }
    return { banlistName, date, output: '', notFound };
}

/**
 * Prints a message listing the cards that were not found for a banlist.
 * @param {string} banlistName 
 * @param {NotFoundCard[]} notFound 
 */
function reportNotFound(banlistName, notFound) {
    if(notFound.length === 0) return;
    console.warn(`Warning: ${notFound.length} card(s) not found in the databases for ${banlistName}:`);
    for(const card of notFound.slice(0, MAX_NOT_FOUND_DISPLAYED)) {
        const hint = card.reason === 'no-exact-match' ? ' (similar names exist, no exact match)' : '';
        console.warn(`  - ${card.name} [${card.status}]${hint}`);
    }
    if(notFound.length > MAX_NOT_FOUND_DISPLAYED) {
        console.warn(`  ... and ${notFound.length - MAX_NOT_FOUND_DISPLAYED} more (see ${NOT_FOUND_LOG})`);
    }
}

/**
 * Writes the .json log of every card that was not found, for all the generated banlists.
 * The content is deterministic (no timestamp): the file only changes when the result changes.
 * @param {{ banlistName: string; date: string; output: string; notFound: NotFoundCard[] }[]} results 
 */
function writeNotFoundLog(results) {
    const log = {
        total: results.reduce((sum, result) => sum + result.notFound.length, 0),
        banlists: {},
    };
    for(const result of results) {
        log.banlists[result.banlistName] = {
            date: result.date,
            file: result.output,
            notFoundCount: result.notFound.length,
            notFound: result.notFound,
        };
    }
    const logPath = path.resolve(process.cwd(), NOT_FOUND_LOG);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2) + '\n', 'utf-8');
    if(log.total === 0) {
        console.log(`All cards were found for every banlist (log: ${NOT_FOUND_LOG})`);
    } else {
        console.warn(`${log.total} card(s) not found in total, details in ${NOT_FOUND_LOG}`);
    }
}

function customBanlist(input, name) {
    const inputPath = path.resolve(process.cwd(), input);
    const banlist = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
    const outputPath = `lflists/${name}.lflist.conf`;
    const date = toDateKey(new Date());
    return generateBanlist(banlist, date, outputPath, name);
}

async function createMasterDuelLflists() {
    const banlists = await crawlBanlists();
    if(!banlists) {
        console.error("no banlist found");
        process.exit(1);
    }
    const results = [];
    const { masterDuel, tcg, ocg } = banlists;
    results.push(generateBanlist(masterDuel, parseAndFormatDate(masterDuel.rawDateText), 'lflists/MasterDuel.lflist.conf', 'MasterDuel'));
    console.log('Master Duel forbidden / limited list successfully generated');
    if(tcg && ocg) {
        // MCG (Master Card Game): cards restricted in Master Duel, TCG and OCG, with the least restrictive status
        const mcg = mergeLeastRestricted([masterDuel, tcg, ocg]);
        // TCG / OCG pages show no date: the label comes from the latest dated list (Master Duel)
        const mcgDate = [masterDuel, tcg, ocg]
            .map(list => parseDateText(list.rawDateText))
            .filter(Boolean)
            .map(toDateKey)
            .sort()
            .at(-1);
        results.push(generateBanlist(mcg, mcgDate, 'lflists/MCG.lflist.conf', 'MCG'));
        console.log(`MCG list successfully generated (${mcg.forbidden.length} forbidden, ${mcg.limited.length} limited, ${mcg.semiLimited.length} semi-limited)`);
    } else {
        console.error('MCG list not generated: the TCG and/or OCG list is missing');
        process.exitCode = 1;
    }
    if(process.env.CUSTOM_BANLIST) {
        results.push(customBanlist(process.env.CUSTOM_BANLIST, process.env.CUSTOM_BANLIST_NAME ?? 'Custom'));
    }
    writeNotFoundLog(results);
}

createMasterDuelLflists();

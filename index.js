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
 * @param {import('puppeteer').Page} page
 * @param {Date} [now]
 * @returns {Promise<{ rawDateText: string; forbidden: string[]; limited: string[]; semiLimited: string[]; }>}
 */
async function scrapePage(page, now = new Date()) {
    const todayKey = toDateKey(now);

    await page.waitForSelector(SELECTED_SELECTOR);
    // Cards are rendered asynchronously ("Loading..." placeholders)
    await page.waitForFunction(
        () => !document.body.innerText.includes('Loading...'),
        { timeout: 30000 }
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
        let currentSectionIndex = -1;
        for (const el of children) {
            if (el.tagName === 'H3') {
                currentSectionIndex++;
            }
            if (el.tagName === 'DIV' && currentSectionIndex >= 0 && currentSectionIndex < 3) {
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
            changes,
        };
    });
    if (!scraped) {
        throw new Error("Unable to target the main container.");
    }

    const { changes, ...banlist } = scraped;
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
 * 
 * @returns {Promise<{ rawDateText: string; forbidden: string[]; limited: string[]; semiLimited: string[]; }>}
 */
async function crawlBanlist() {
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
        return await scrapePage(page);
    } catch (error) {
        console.error('Error while crawling:', error.message);
    } finally {
        await browser.close();
    }
}


/**
 * 
 * @param {string[]} mdDocument 
 * @param {string} listLabel 
 * @param {string[]} currentList 
 * @param {number} limit 
 */
function pushToDocument(mdDocument, listLabel, currentList, limit) {
    if(currentList.length > 0) {
        mdDocument.push(listLabel);
        for(const cardName of currentList) {
            const cards = findDBItem(cardName);
            if(cards && cards.length > 0) {
                const targetNormalized = normalizeName(cardName);
                const correctCards = cards.filter(card => 
                    normalizeName(card.refinedName) === targetNormalized ||
                    normalizeName(card.name) === targetNormalized
                );
                if(correctCards.length === 0) {
                    console.log(`card not found: ${cardName}`);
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
                console.log(`card not found: ${cardName}`);
            }
        }
    }
}

/**
 * 
 * @param {{ forbidden: string[]; limited: string[]; semiLimited: string[]; }} banlist 
 * @param {string} date 
 * @param {string} output 
 * @param {string} banlistName 
 */
function generateBanlist(banlist, date, output, banlistName) {
    if(banlist.forbidden.length + banlist.limited.length + banlist.semiLimited.length > 0) {
        const mdDocument = [
            `#[${date} ${banlistName}]`, 
            `!${date} ${banlistName}`
        ];
        pushToDocument(mdDocument, '#Forbidden', banlist.forbidden, 0);
        pushToDocument(mdDocument, '#Limited', banlist.limited, 1);
        pushToDocument(mdDocument, '#Semi-limited', banlist.semiLimited, 2);
        const outputPath = path.resolve(process.cwd(), output);
        fs.writeFileSync(outputPath, mdDocument.join('\n'), 'utf-8');
    }
}

function customBanlist(input, name) {
    const inputPath = path.resolve(process.cwd(), input);
    const banlist = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
    const outputPath = `lflists/${name}.lflist.conf`;
    const date = toDateKey(new Date());
    generateBanlist(banlist, date, outputPath, name);
}

async function createMasterDuelLflists() {
    const banlist = await crawlBanlist();
    if(!banlist) {
        console.error("no banlist found");
        process.exit(1);
    }
    generateBanlist(banlist, parseAndFormatDate(banlist.rawDateText), 'lflists/MasterDuel.lflist.conf', 'MasterDuel');
    console.log('Master Duel forbidden / limited list successfully generated');
    if(process.env.CUSTOM_BANLIST) {
        customBanlist(process.env.CUSTOM_BANLIST, process.env.CUSTOM_BANLIST_NAME ?? 'Custom')
    }
}

createMasterDuelLflists();

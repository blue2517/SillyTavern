import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import _ from 'lodash';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import bytes from 'bytes';

import { SETTINGS_FILE } from '../constants.js';
import { getConfigValue, generateTimestamp, removeOldBackups } from '../util.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { FileStateCache, presetStateCache } from '../cloud-delta.js';

const settingsCache = new FileStateCache();

const ENABLE_EXTENSIONS = !!getConfigValue('extensions.enabled', true, 'boolean');
const ENABLE_EXTENSIONS_AUTO_UPDATE = !!getConfigValue('extensions.autoUpdate', true, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const ENABLE_REQUEST_COMPRESSION = !!getConfigValue('performance.requestCompression.enabled', true, 'boolean');
const REQUEST_COMPRESSION_MIN = bytes.parse(getConfigValue('performance.requestCompression.minPayloadSize', '16kb'));
const REQUEST_COMPRESSION_MAX = bytes.parse(getConfigValue('performance.requestCompression.maxPayloadSize', '100mb'));
const REQUEST_COMPRESSION_TIMEOUT = Number(getConfigValue('performance.requestCompression.timeout', 10000, 'number'));

// 10 minutes
const AUTOSAVE_INTERVAL = 10 * 60 * 1000;

/**
 * Map of functions to trigger settings autosave for a user.
 * @type {Map<string, function>}
 */
const AUTOSAVE_FUNCTIONS = new Map();

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @returns {void}
 */
function triggerAutoSave(handle) {
    if (!AUTOSAVE_FUNCTIONS.has(handle)) {
        const throttledAutoSave = _.throttle(() => backupUserSettings(handle, true), AUTOSAVE_INTERVAL);
        AUTOSAVE_FUNCTIONS.set(handle, throttledAutoSave);
    }

    const functionToCall = AUTOSAVE_FUNCTIONS.get(handle);
    if (functionToCall && typeof functionToCall === 'function') {
        functionToCall();
    }
}

/**
 * Reads and parses files from a directory.
 * @param {string} directoryPath Path to the directory
 * @param {string} fileExtension File extension
 * @returns {Array} Parsed files
 */
function readAndParseFromDirectory(directoryPath, fileExtension = '.json') {
    const files = fs
        .readdirSync(directoryPath)
        .filter(x => path.parse(x).ext == fileExtension)
        .sort();

    const parsedFiles = [];

    files.forEach(item => {
        try {
            const file = fs.readFileSync(path.join(directoryPath, item), 'utf-8');
            parsedFiles.push(fileExtension == '.json' ? JSON.parse(file) : file);
        } catch {
            // skip
        }
    });

    return parsedFiles;
}

/**
 * Gets a sort function for sorting strings.
 * @param {*} _
 * @returns {(a: string, b: string) => number} Sort function
 */
function sortByName(_) {
    return (a, b) => a.localeCompare(b);
}

/**
 * Gets backup file prefix for user settings.
 * @param {string} handle User handle
 * @returns {string} File prefix
 */
export function getSettingsBackupFilePrefix(handle) {
    return `settings_${handle}_`;
}

function readPresetsFromDirectory(directoryPath, options = {}) {
    const {
        sortFunction,
        removeFileExtension = false,
        fileExtension = '.json',
    } = options;

    const files = fs.readdirSync(directoryPath).sort(sortFunction).filter(x => path.parse(x).ext == fileExtension);
    const fileContents = [];
    const fileNames = [];
    const revisions = {};

    files.forEach(item => {
        try {
            const fullPath = path.join(directoryPath, item);
            const entry = presetStateCache.getOrLoadJson(fullPath);
            if (!entry) {
                return;
            }
            const name = removeFileExtension ? item.replace(/\.[^/.]+$/, '') : item;
            fileContents.push(entry.rawText);
            fileNames.push(name);
            revisions[name] = entry.revision;
        } catch {
            // skip
            console.warn(`${item} is not a valid JSON`);
        }
    });

    return { fileContents, fileNames, revisions };
}

async function backupSettings() {
    try {
        const userHandles = await getAllUserHandles();

        for (const handle of userHandles) {
            backupUserSettings(handle, true);
        }
    } catch (err) {
        console.error('Could not backup settings file', err);
    }
}

/**
 * Makes a backup of the user's settings file.
 * @param {string} handle User handle
 * @param {boolean} preventDuplicates Prevent duplicate backups
 * @returns {void}
 */
function backupUserSettings(handle, preventDuplicates) {
    const userDirectories = getUserDirectories(handle);

    if (!fs.existsSync(userDirectories.root)) {
        return;
    }

    const backupFile = path.join(userDirectories.backups, `${getSettingsBackupFilePrefix(handle)}${generateTimestamp()}.json`);
    const sourceFile = path.join(userDirectories.root, SETTINGS_FILE);

    if (preventDuplicates && isDuplicateBackup(handle, sourceFile)) {
        return;
    }

    if (!fs.existsSync(sourceFile)) {
        return;
    }

    fs.copyFileSync(sourceFile, backupFile);
    removeOldBackups(userDirectories.backups, `settings_${handle}`);
}

/**
 * Checks if the backup would be a duplicate.
 * @param {string} handle User handle
 * @param {string} sourceFile Source file path
 * @returns {boolean} True if the backup is a duplicate
 */
function isDuplicateBackup(handle, sourceFile) {
    const latestBackup = getLatestBackup(handle);
    if (!latestBackup) {
        return false;
    }
    return areFilesEqual(latestBackup, sourceFile);
}

/**
 * Returns true if the two files are equal.
 * @param {string} file1 File path
 * @param {string} file2 File path
 */
function areFilesEqual(file1, file2) {
    if (!fs.existsSync(file1) || !fs.existsSync(file2)) {
        return false;
    }

    const content1 = fs.readFileSync(file1);
    const content2 = fs.readFileSync(file2);
    return content1.toString() === content2.toString();
}

/**
 * Gets the latest backup file for a user.
 * @param {string} handle User handle
 * @returns {string|null} Latest backup file. Null if no backup exists.
 */
function getLatestBackup(handle) {
    const userDirectories = getUserDirectories(handle);
    const backupFiles = fs.readdirSync(userDirectories.backups)
        .filter(x => x.startsWith(getSettingsBackupFilePrefix(handle)))
        .map(x => ({ name: x, ctime: fs.statSync(path.join(userDirectories.backups, x)).ctimeMs }));
    const latestBackup = backupFiles.sort((a, b) => b.ctime - a.ctime)[0]?.name;
    if (!latestBackup) {
        return null;
    }
    return path.join(userDirectories.backups, latestBackup);
}

export const router = express.Router();

router.post('/save', function (request, response) {
    try {
        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        const writer = (p, txt) => writeFileAtomicSync(p, txt, 'utf8');

        if (request.body && typeof request.body.__delta === 'object' && request.body.__delta !== null) {
            const { baseRevision, ops } = request.body.__delta;
            const res = settingsCache.applyDeltaAndSaveJson(pathToSettings, baseRevision, ops, writer);
            if (!res.ok) {
                return response.status(409).send({ result: 'resync_required' });
            }
            triggerAutoSave(request.user.profile.handle);
            return response.send({ result: 'ok', revision: res.revision });
        }

        const res = settingsCache.saveFullJson(pathToSettings, request.body, writer);
        triggerAutoSave(request.user.profile.handle);
        response.send({ result: 'ok', revision: res.revision });
    } catch (err) {
        console.error(err);
        response.send(err);
    }
});

// Wintermute's code
router.post('/get', (request, response) => {
    const requestedFields = Array.isArray(request.body?.fields) ? new Set(request.body.fields) : null;
    const want = (field) => !requestedFields || requestedFields.has(field);

    const payload = {
        enable_extensions: ENABLE_EXTENSIONS,
        enable_extensions_auto_update: ENABLE_EXTENSIONS_AUTO_UPDATE,
        enable_accounts: ENABLE_ACCOUNTS,
        request_compression: {
            enabled: ENABLE_REQUEST_COMPRESSION,
            minPayloadSize: REQUEST_COMPRESSION_MIN || 0,
            maxPayloadSize: REQUEST_COMPRESSION_MAX || 0,
            timeout: REQUEST_COMPRESSION_TIMEOUT || 0,
        },
    };
    const preset_revisions = {};

    if (want('settings')) {
        try {
            const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
            const entry = settingsCache.getOrLoadJson(pathToSettings);
            if (!entry) {
                return response.sendStatus(500);
            }
            payload.settings = entry.rawText;
            payload.settings_revision = entry.revision;
        } catch (e) {
            return response.sendStatus(500);
        }
    }

    // NovelAI Settings
    if (want('novelai_settings') || want('novelai_setting_names')) {
        const { fileContents: novelai_settings, fileNames: novelai_setting_names, revisions }
            = readPresetsFromDirectory(request.user.directories.novelAI_Settings, {
                sortFunction: sortByName(request.user.directories.novelAI_Settings),
                removeFileExtension: true,
            });
        if (want('novelai_settings')) payload.novelai_settings = novelai_settings;
        if (want('novelai_setting_names')) payload.novelai_setting_names = novelai_setting_names;
        preset_revisions.novel = revisions;
    }

    // OpenAI Settings
    if (want('openai_settings') || want('openai_setting_names')) {
        const { fileContents: openai_settings, fileNames: openai_setting_names, revisions }
            = readPresetsFromDirectory(request.user.directories.openAI_Settings, {
                sortFunction: sortByName(request.user.directories.openAI_Settings), removeFileExtension: true,
            });
        if (want('openai_settings')) payload.openai_settings = openai_settings;
        if (want('openai_setting_names')) payload.openai_setting_names = openai_setting_names;
        preset_revisions.openai = revisions;
    }

    // TextGenerationWebUI Settings
    if (want('textgenerationwebui_presets') || want('textgenerationwebui_preset_names')) {
        const { fileContents: textgenerationwebui_presets, fileNames: textgenerationwebui_preset_names, revisions }
            = readPresetsFromDirectory(request.user.directories.textGen_Settings, {
                sortFunction: sortByName(request.user.directories.textGen_Settings), removeFileExtension: true,
            });
        if (want('textgenerationwebui_presets')) payload.textgenerationwebui_presets = textgenerationwebui_presets;
        if (want('textgenerationwebui_preset_names')) payload.textgenerationwebui_preset_names = textgenerationwebui_preset_names;
        preset_revisions.textgenerationwebui = revisions;
    }

    //Kobold
    if (want('koboldai_settings') || want('koboldai_setting_names')) {
        const { fileContents: koboldai_settings, fileNames: koboldai_setting_names, revisions }
            = readPresetsFromDirectory(request.user.directories.koboldAI_Settings, {
                sortFunction: sortByName(request.user.directories.koboldAI_Settings), removeFileExtension: true,
            });
        if (want('koboldai_settings')) payload.koboldai_settings = koboldai_settings;
        if (want('koboldai_setting_names')) payload.koboldai_setting_names = koboldai_setting_names;
        preset_revisions.kobold = revisions;
    }

    if (want('world_names')) {
        const worldFiles = fs
            .readdirSync(request.user.directories.worlds)
            .filter(file => path.extname(file).toLowerCase() === '.json')
            .sort((a, b) => a.localeCompare(b));
        payload.world_names = worldFiles.map(item => path.parse(item).name);
    }

    if (want('themes')) payload.themes = readAndParseFromDirectory(request.user.directories.themes);
    if (want('movingUIPresets')) payload.movingUIPresets = readAndParseFromDirectory(request.user.directories.movingUI);
    if (want('quickReplyPresets')) payload.quickReplyPresets = readAndParseFromDirectory(request.user.directories.quickreplies);

    if (want('instruct')) payload.instruct = readAndParseFromDirectory(request.user.directories.instruct);
    if (want('context')) payload.context = readAndParseFromDirectory(request.user.directories.context);
    if (want('sysprompt')) payload.sysprompt = readAndParseFromDirectory(request.user.directories.sysprompt);
    if (want('reasoning')) payload.reasoning = readAndParseFromDirectory(request.user.directories.reasoning);

    if (Object.keys(preset_revisions).length > 0) {
        payload.preset_revisions = preset_revisions;
    }

    response.send(payload);
});

router.post('/get-snapshots', async (request, response) => {
    try {
        const snapshots = fs.readdirSync(request.user.directories.backups);
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);
        const userSnapshots = snapshots.filter(x => x.startsWith(userFilesPattern));

        const result = userSnapshots.map(x => {
            const stat = fs.statSync(path.join(request.user.directories.backups, x));
            return { date: stat.ctimeMs, name: x, size: stat.size };
        });

        response.json(result);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        const content = fs.readFileSync(snapshotPath, 'utf8');

        response.send(content);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/make-snapshot', async (request, response) => {
    try {
        backupUserSettings(request.user.profile.handle, false);
        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        fs.rmSync(pathToSettings, { force: true });
        fs.copyFileSync(snapshotPath, pathToSettings);
        settingsCache.invalidate(pathToSettings);

        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

/**
 * Initializes the settings endpoint
 */
export async function init() {
    await backupSettings();
}

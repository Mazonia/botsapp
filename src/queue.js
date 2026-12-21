const fs = require('fs');
const path = require('path');
const config = require('./config');

/**
 * Serialized anti-ban send queue. One per workspace, so every WhatsApp number
 * has its own pacing, warmup profile and persisted daily limit.
 */
class SendQueue {
    /** @param {{dir: string, logger: object, emit: Function, settings: Function}} ctx */
    constructor(ctx) {
        this.ctx = ctx;
        this.logger = ctx.logger;
        this.queue = [];
        this.isRunning = false;
        this.isPaused = false;
        this.dailyCount = 0;
        this.dailyDate = new Date().toDateString();
        this.dailyCountFile = path.join(ctx.dir, '.daily_count.json');
        this.sessionStartFile = path.join(ctx.dir, '.session_start');
        this.loadDailyCount();
    }

    get dailyLimit() {
        const s = this.ctx.settings ? this.ctx.settings() : null;
        return (s && s.dailyLimit) || config.DAILY_SEND_LIMIT;
    }

    // The daily anti-ban counter survives restarts, so restarting can't bypass the daily limit
    loadDailyCount() {
        try {
            if (fs.existsSync(this.dailyCountFile)) {
                const saved = JSON.parse(fs.readFileSync(this.dailyCountFile, 'utf8'));
                if (saved && saved.date === this.dailyDate && Number.isFinite(saved.count)) {
                    this.dailyCount = Math.max(0, saved.count);
                }
            }
        } catch (_) {}
    }

    saveDailyCount() {
        try {
            fs.writeFileSync(this.dailyCountFile, JSON.stringify({ date: this.dailyDate, count: this.dailyCount }));
        } catch (err) {
            this.logger.warn('AntiBan', `Could not persist daily send count: ${err.message}`);
        }
    }

    emitQueueChange() {
        if (this.ctx.emit) this.ctx.emit('queue:update', this.getStats());
    }

    getDailySendCount() {
        const today = new Date().toDateString();
        if (today !== this.dailyDate) {
            this.dailyDate = today;
            this.dailyCount = 0;
        }
        return this.dailyCount;
    }

    incrementDailyCount() {
        this.getDailySendCount();
        this.dailyCount++;
        this.saveDailyCount();
        this.emitQueueChange();
        return this.dailyCount;
    }

    hasSessionStart() {
        return fs.existsSync(this.sessionStartFile);
    }

    getSessionAgeHours() {
        try {
            if (fs.existsSync(this.sessionStartFile)) {
                const ts = parseInt(fs.readFileSync(this.sessionStartFile, 'utf8'), 10);
                return (Date.now() - ts) / (1000 * 60 * 60);
            }
        } catch (_) {}
        return 999; // Default to warmed if file not present
    }

    recordSessionStart() {
        try {
            fs.writeFileSync(this.sessionStartFile, String(Date.now()));
            this.logger.antiBan('New WhatsApp session recorded. Warmup delays active.');
        } catch (err) {
            this.logger.error('AntiBan', 'Failed to write session start file', err.message);
        }
    }

    resetSessionAge() {
        try {
            if (fs.existsSync(this.sessionStartFile)) fs.unlinkSync(this.sessionStartFile);
            this.dailyCount = 0;
            this.saveDailyCount();
            this.emitQueueChange();
        } catch (_) {}
    }

    getInterMessageDelay() {
        if (!config.WARMUP_PROTECTION) {
            return { min: 4000, max: 8000, label: 'warmup-disabled (4–8s)' };
        }

        const ageHours = this.getSessionAgeHours();
        const multiplier = config.ANTI_BAN_SPEED_MULTIPLIER || 1.0;

        let delay;
        if (ageHours < 1) {
            delay = { min: 45000, max: 90000, label: 'new-session (45–90s)' };
        } else if (ageHours < 24) {
            delay = { min: 20000, max: 40000, label: 'day-1 warmup (20–40s)' };
        } else if (ageHours < 72) {
            delay = { min: 12000, max: 25000, label: 'day-2/3 warmup (12–25s)' };
        } else {
            delay = { min: 6000, max: 15000, label: 'warmed (6–15s)' };
        }

        return {
            min: Math.round(delay.min * multiplier),
            max: Math.round(delay.max * multiplier),
            label: `${delay.label} [x${multiplier}]`
        };
    }

    calculateTypingDuration(text) {
        if (!text) return 3000;
        const charsPerSec = 35 + Math.random() * 20; // 35-55 chars/sec
        const rawMs = (text.length / charsPerSec) * 1000;
        // Cap between 4s and 25s
        return Math.min(25000, Math.max(4000, rawMs));
    }

    async sleep(ms) {
        return new Promise(resolve => {
            this._sleepTimer = setTimeout(resolve, ms);
        });
    }

    async randomDelay(minMs, maxMs) {
        const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
        await this.sleep(ms);
    }

    enqueue({ taskFn, priority = 'normal', meta = {} }) {
        return new Promise((resolve, reject) => {
            if (this.stopped) {
                reject(new Error('This workspace has been shut down'));
                return;
            }
            const job = {
                id: 'job_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                priority,
                meta,
                taskFn,
                resolve,
                reject,
                createdAt: new Date().toISOString()
            };

            // High priority jobs go to the front
            if (priority === 'high') {
                const insertIndex = this.queue.findIndex(j => j.priority !== 'high');
                if (insertIndex === -1) {
                    this.queue.push(job);
                } else {
                    this.queue.splice(insertIndex, 0, job);
                }
            } else {
                this.queue.push(job);
            }

            this.logger.antiBan(`Job enqueued (${priority}): ${meta.to || 'unknown'}, queue size: ${this.queue.length}`);
            this.emitQueueChange();
            this.process();
        });
    }

    async process() {
        if (this.isRunning || this.isPaused || this.queue.length === 0) {
            return;
        }

        this.isRunning = true;

        while (this.queue.length > 0 && !this.isPaused && !this.stopped) {
            const currentDaily = this.getDailySendCount();
            const limit = this.dailyLimit;
            if (currentDaily >= limit) {
                this.logger.warn('AntiBan', `Daily limit of ${limit} reached. Queue paused until midnight.`);
                const err = new Error(`Daily send limit (${limit}) reached. Paused to prevent WhatsApp ban.`);

                // Reject all remaining jobs in queue
                while (this.queue.length > 0) {
                    const droppedJob = this.queue.shift();
                    droppedJob.reject(err);
                }
                break;
            }

            const job = this.queue.shift();
            this.emitQueueChange();

            try {
                const result = await job.taskFn();
                this.incrementDailyCount();
                job.resolve(result);
            } catch (err) {
                this.logger.error('AntiBan', `Job ${job.id} failed:`, err.message);
                job.reject(err);
            }

            // Human delay before next job if there are more jobs
            if (this.queue.length > 0 && !this.isPaused && !this.stopped) {
                const spacing = this.getInterMessageDelay();
                this.logger.antiBan(`Waiting ${spacing.label} before next message. Remaining: ${this.queue.length}`);
                await this.randomDelay(spacing.min, spacing.max);
            }
        }

        this.isRunning = false;
        this.emitQueueChange();
    }

    pause() {
        this.isPaused = true;
        this.logger.warn('AntiBan', 'Send queue manually paused.');
        this.emitQueueChange();
    }

    resume() {
        if (this.isPaused) {
            this.isPaused = false;
            this.logger.info('AntiBan', 'Send queue resumed.');
            this.emitQueueChange();
            this.process();
        }
    }

    clear(reason = 'Queue was cleared by administrator') {
        const droppedCount = this.queue.length;
        const err = new Error(reason);
        while (this.queue.length > 0) {
            const j = this.queue.shift();
            j.reject(err);
        }
        this.logger.warn('AntiBan', `Cleared ${droppedCount} jobs from queue.`);
        this.emitQueueChange();
        return droppedCount;
    }

    /** Called when the workspace is deleted: rejects pending jobs and stops pacing timers. */
    stop() {
        this.stopped = true;
        if (this._sleepTimer) clearTimeout(this._sleepTimer);
        this.clear('This workspace has been shut down');
    }

    getStats() {
        const age = this.getSessionAgeHours();
        return {
            queue_size: this.queue.length,
            is_processing: this.isRunning,
            is_paused: this.isPaused,
            daily_count: this.getDailySendCount(),
            daily_limit: this.dailyLimit,
            session_age_hours: age >= 999 ? null : parseFloat(age.toFixed(1)),
            delay_profile: this.getInterMessageDelay()
        };
    }
}

module.exports = SendQueue;

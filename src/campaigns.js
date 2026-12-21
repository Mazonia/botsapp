const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./utils/jsonStore');
const phoneUtils = require('./utils/phone');

/** Broadcast campaigns for one workspace. */
class CampaignManager {
    /** @param {{dir: string, logger: object, emit: Function, queue: object, whatsapp: object}} ctx */
    constructor(ctx) {
        this.ctx = ctx;
        this.logger = ctx.logger;
        this.file = path.join(ctx.dir, 'campaigns.json');
        this.campaigns = this.loadCampaigns();
    }

    loadCampaigns() {
        try {
            const data = readJson(this.file, []);
            if (!Array.isArray(data)) return [];
            // A campaign that was running when the server stopped is no longer being sent
            data.forEach(c => { if (c.status === 'running') c.status = 'paused'; });
            return data;
        } catch (err) {
            this.logger.error('Campaigns', 'Failed to read campaigns file:', err.message);
            this.readFailed = true;
            return [];
        }
    }

    saveCampaigns() {
        if (this.readFailed) return; // never overwrite a file we failed to parse
        try {
            writeJson(this.file, this.campaigns);
        } catch (err) {
            this.logger.error('Campaigns', 'Failed to save campaigns file:', err.message);
        }
    }

    emitUpdate(campaign) {
        if (this.ctx.emit) this.ctx.emit('campaign:update', campaign);
    }

    getCampaigns() {
        return this.campaigns;
    }

    getCampaign(id) {
        return this.campaigns.find(c => c.id === id);
    }

    createCampaign({ name, template, contacts, mediaUrl = null, intervalSeconds = 20 }) {
        const id = 'camp_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');

        const formattedContacts = contacts.map(c => ({
            phone: phoneUtils.normalizePhoneNumber(c.phone || c),
            name: String(c.name || '').slice(0, 100),
            customFields: c.customFields && typeof c.customFields === 'object' ? c.customFields : {},
            status: 'pending',
            error: null,
            sentAt: null
        })).filter(c => phoneUtils.isValidPhone(c.phone));

        const campaign = {
            id,
            name: String(name || 'Broadcast ' + new Date().toLocaleDateString()).slice(0, 100),
            template: String(template).slice(0, 4096),
            mediaUrl: mediaUrl || null,
            intervalSeconds: Math.max(10, parseInt(intervalSeconds || '20', 10) || 20),
            status: 'draft',
            contacts: formattedContacts,
            stats: {
                total: formattedContacts.length,
                sent: 0,
                failed: 0,
                pending: formattedContacts.length
            },
            createdAt: new Date().toISOString(),
            startedAt: null,
            finishedAt: null
        };

        this.campaigns.unshift(campaign);
        this.saveCampaigns();
        this.logger.info('Campaigns', `Created campaign "${campaign.name}" with ${formattedContacts.length} recipients`);
        return campaign;
    }

    async startCampaign(id) {
        const campaign = this.getCampaign(id);
        if (!campaign) throw new Error('Campaign not found');
        if (campaign.status === 'running') throw new Error('Campaign already running');
        if (['completed', 'cancelled'].includes(campaign.status)) throw new Error(`Campaign is ${campaign.status}`);

        campaign.status = 'running';
        if (!campaign.startedAt) campaign.startedAt = new Date().toISOString();
        this.saveCampaigns();
        this.emitUpdate(campaign);

        this.logger.info('Campaigns', `Starting campaign: ${campaign.name}`);
        this.runCampaignLoop(campaign);
        return campaign;
    }

    pauseCampaign(id) {
        const campaign = this.getCampaign(id);
        if (!campaign) throw new Error('Campaign not found');

        campaign.status = 'paused';
        this.saveCampaigns();
        this.emitUpdate(campaign);
        this.logger.info('Campaigns', `Paused campaign: ${campaign.name}`);
        return campaign;
    }

    resumeCampaign(id) {
        return this.startCampaign(id);
    }

    cancelCampaign(id) {
        const campaign = this.getCampaign(id);
        if (!campaign) throw new Error('Campaign not found');

        campaign.status = 'cancelled';
        campaign.finishedAt = new Date().toISOString();
        this.saveCampaigns();
        this.emitUpdate(campaign);
        this.logger.info('Campaigns', `Cancelled campaign: ${campaign.name}`);
        return campaign;
    }

    deleteCampaign(id) {
        const campaign = this.getCampaign(id);
        if (campaign) campaign.status = 'cancelled'; // stops a running loop
        this.campaigns = this.campaigns.filter(c => c.id !== id);
        this.saveCampaigns();
        this.logger.info('Campaigns', `Deleted campaign ${id}`);
        return true;
    }

    /** Workspace shutdown: stop every running loop without marking campaigns finished. */
    stop() {
        this.stopped = true;
        this.campaigns.forEach(c => { if (c.status === 'running') c.status = 'paused'; });
    }

    async runCampaignLoop(campaign) {
        const { queue, whatsapp } = this.ctx;
        for (const contact of campaign.contacts) {
            if (campaign.status !== 'running' || this.stopped) {
                this.logger.info('Campaigns', `Campaign ${campaign.name} loop halted (status: ${campaign.status})`);
                break;
            }

            if (contact.status !== 'pending') continue;

            let personalized = campaign.template
                .replace(/\{\{name\}\}/gi, contact.name || 'there')
                .replace(/\{\{phone\}\}/gi, contact.phone);

            if (contact.customFields && typeof contact.customFields === 'object') {
                for (const [k, v] of Object.entries(contact.customFields)) {
                    const key = String(k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    personalized = personalized.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'gi'), String(v));
                }
            }

            try {
                await queue.enqueue({
                    priority: 'normal',
                    meta: { to: contact.phone, category: 'campaign', campaignId: campaign.id },
                    taskFn: async () => {
                        if (campaign.mediaUrl) {
                            return whatsapp.sendMediaMessage(contact.phone, campaign.mediaUrl, 'broadcast', null, personalized);
                        }
                        return whatsapp.sendTextMessage(contact.phone, personalized);
                    }
                });

                contact.status = 'sent';
                contact.sentAt = new Date().toISOString();
                campaign.stats.sent++;
                campaign.stats.pending--;
            } catch (err) {
                if (this.stopped) break;
                contact.status = 'failed';
                contact.error = err.message;
                campaign.stats.failed++;
                campaign.stats.pending--;
                this.logger.error('Campaigns', `Failed message to ${contact.phone} in campaign ${campaign.name}:`, err.message);
            }

            this.saveCampaigns();
            this.emitUpdate(campaign);
        }

        const pendingCount = campaign.contacts.filter(c => c.status === 'pending').length;
        if (pendingCount === 0 && campaign.status === 'running') {
            campaign.status = 'completed';
            campaign.finishedAt = new Date().toISOString();
            this.saveCampaigns();
            this.emitUpdate(campaign);
            this.logger.success('Campaigns', `Campaign completed: ${campaign.name}`);
        }
    }
}

module.exports = CampaignManager;

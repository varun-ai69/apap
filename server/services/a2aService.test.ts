import type { Database } from '../db/client';
import { AuthenticatedPrincipal } from '../auth/types';
import { ApapA2AService } from './a2aService';
import { createPolicyContext } from './policy';

const db = {} as Database;

function principal(scopes: string[]) {
    return new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], scopes, {});
}

function context(scopes: string[]) {
    return createPolicyContext(db, principal(scopes));
}

describe('ApapA2AService', () => {
    test('maps a read skill to the shared service operation', async () => {
        const row = { id: 1, uri: 'apap://templates/1' };
        const listTemplates = jest.fn().mockResolvedValue([row]);
        const service = new ApapA2AService({ listTemplates } as any);

        const result = await service.execute(
            context(['apap:templates:read']),
            { skillId: 'list-templates', input: { limit: 10, offset: 2 } },
        );
        expect(result).toEqual({
            skillId: 'list-templates',
            result: [expect.objectContaining({
                $class: 'org.accordproject.protocol@1.0.0.Template',
                $identifier: row.uri,
                uri: row.uri,
            })],
        });
        expect((result.result as any[])[0]).not.toHaveProperty('id');
        expect(listTemplates).toHaveBeenCalledWith(
            expect.objectContaining({ db, principal: expect.objectContaining({ sub: 'agent-1' }) }),
            { limit: 10, offset: 2 },
        );
    });

    test('passes the principal through the service authorization seam', async () => {
        const actorContext = context(['apap:agreements:read']);
        const getAgreementById = jest.fn().mockResolvedValue({ id: 7 });
        const service = new ApapA2AService({ getAgreementById } as any);

        await service.execute(actorContext, { skillId: 'get-agreement', input: { id: 7 } });
        expect(getAgreementById).toHaveBeenCalledWith(actorContext, 7);
    });

    test('rejects insufficient scope in the shared service before touching the database', async () => {
        const service = new ApapA2AService();

        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'list-agreements', input: {} },
        )).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE', statusCode: 403 });
    });

    test('accepts the exact scope required by a shared operation', async () => {
        const getTemplateById = jest.fn().mockResolvedValue({ id: 2 });
        const service = new ApapA2AService({ getTemplateById } as any);
        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'get-template', input: { id: 2 } },
        )).resolves.toMatchObject({ skillId: 'get-template' });
    });

    test('validates invocation input and supported skills', async () => {
        const service = new ApapA2AService();
        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'get-template', input: { id: 'not-an-id' } },
        )).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'create-agreement', input: {} },
        )).rejects.toMatchObject({
            code: 'INVALID_PAYLOAD',
            details: { supportedSkills: expect.not.arrayContaining(['create-agreement']) },
        });
    });

    test.each([
        ['get-agreement', 'apap:agreements:read', 'getAgreementByUri'],
        ['get-template', 'apap:templates:read', 'getTemplateByUri'],
    ])('%s accepts the URI returned by its list skill', async (skillId, scope, operationName) => {
        const uri = 'lesson:123';
        const getByUri = jest.fn().mockResolvedValue({ id: 7, uri });
        const service = new ApapA2AService({ [operationName]: getByUri } as any);

        const result = await service.execute(
            context([scope]),
            { skillId, input: { id: uri } },
        );

        expect(getByUri).toHaveBeenCalledWith(expect.anything(), uri);
        expect(result).toMatchObject({ skillId, result: { uri } });
    });

    test('maps trigger input without losing the request payload', async () => {
        const triggerAgreement = jest.fn().mockResolvedValue({ response: 'ok' });
        const service = new ApapA2AService({ triggerAgreement } as any);
        const request = { $class: 'org.example.Request', amount: 10 };

        await service.execute(
            context(['apap:trigger:invoke']),
            { skillId: 'trigger-agreement', input: { id: 3, request } },
        );
        expect(triggerAgreement).toHaveBeenCalledWith(
            expect.objectContaining({ db, principal: expect.objectContaining({ sub: 'agent-1' }) }),
            3,
            request,
        );
    });

    test('trigger-agreement accepts the URI returned by list-agreements without agreements:read', async () => {
        const uri = 'ap://agreement-demo@1.0.0';
        const listAgreements = jest.fn().mockResolvedValue([{ id: 42, uri, template: 'ap://tpl', agreementStatus: 'DRAFT', data: {} }]);
        const resolveAgreementId = jest.fn().mockResolvedValue(42);
        const triggerAgreement = jest.fn().mockResolvedValue({ result: { penalty: 10 }, state: { count: 1 } });
        const service = new ApapA2AService({ listAgreements, resolveAgreementId, triggerAgreement } as any);

        const listed = await service.execute(
            context(['apap:agreements:read']),
            { skillId: 'list-agreements', input: {} },
        );
        const listedItem = (listed.result as Array<Record<string, unknown>>)[0];
        expect(listedItem).not.toHaveProperty('id');
        expect(listedItem.$identifier).toBe(uri);

        const triggerContext = context(['apap:trigger:invoke']);
        const request = { $class: 'org.example.Request', amount: 10 };
        const triggered = await service.execute(
            triggerContext,
            { skillId: 'trigger-agreement', input: { id: listedItem.$identifier, request } },
        );

        expect(resolveAgreementId).toHaveBeenCalledWith(triggerContext, uri, 'agreements:trigger');
        expect(triggerAgreement).toHaveBeenCalledWith(triggerContext, 42, request);
        expect(triggered).toEqual({
            skillId: 'trigger-agreement',
            result: { result: { penalty: 10 }, state: { count: 1 } },
        });
    });

    test('trigger-agreement rejects URI invocation when principal lacks apap:trigger:invoke before resolving ID', async () => {
        const resolveAgreementId = jest.fn();
        const triggerAgreement = jest.fn();
        const service = new ApapA2AService({ resolveAgreementId, triggerAgreement } as any);

        await expect(service.execute(
            context(['apap:agreements:read']),
            { skillId: 'trigger-agreement', input: { id: 'demo:a2a', request: {} } },
        )).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE', statusCode: 403 });

        expect(resolveAgreementId).not.toHaveBeenCalled();
        expect(triggerAgreement).not.toHaveBeenCalled();
    });

    test('trigger-agreement resolves agreement URI via real resolveAgreementId and propagates AGREEMENT_NOT_FOUND', async () => {
        const limit = jest.fn()
            .mockResolvedValueOnce([{ id: 42 }])
            .mockResolvedValueOnce([]);
        const where = jest.fn(() => ({ limit }));
        const from = jest.fn(() => ({ where }));
        const select = jest.fn(() => ({ from }));
        const fakeDb = { select } as unknown as Database;

        const triggerAgreement = jest.fn().mockResolvedValue({ result: { ok: true } });
        const service = new ApapA2AService({ triggerAgreement } as any);
        const actorContext = createPolicyContext(fakeDb, principal(['apap:trigger:invoke']));
        const request = { $class: 'org.example.Request' };

        await expect(service.execute(
            actorContext,
            { skillId: 'trigger-agreement', input: { id: 'https://example.com/agreements/42', request } },
        )).resolves.toEqual({
            skillId: 'trigger-agreement',
            result: { result: { ok: true } },
        });
        expect(select).toHaveBeenCalledTimes(1);
        expect(triggerAgreement).toHaveBeenCalledWith(actorContext, 42, request);

        await expect(service.execute(
            actorContext,
            { skillId: 'trigger-agreement', input: { id: 'https://example.com/agreements/missing', request } },
        )).rejects.toMatchObject({ code: 'AGREEMENT_NOT_FOUND', statusCode: 404 });
        expect(triggerAgreement).toHaveBeenCalledTimes(1);
    });

    test.each([
        'demo:a2a',
        'ap://agreement-1@1.0.0',
        'https://example.com/agreements/1',
    ])('trigger-agreement accepts valid URI format %p', async (uri) => {
        const resolveAgreementId = jest.fn().mockResolvedValue(9);
        const triggerAgreement = jest.fn().mockResolvedValue({ result: { ok: true } });
        const service = new ApapA2AService({ resolveAgreementId, triggerAgreement } as any);

        await service.execute(
            context(['apap:trigger:invoke']),
            { skillId: 'trigger-agreement', input: { id: uri, request: {} } },
        );
        expect(resolveAgreementId).toHaveBeenCalledWith(expect.anything(), uri, 'agreements:trigger');
        expect(triggerAgreement).toHaveBeenCalledWith(expect.anything(), 9, {});
    });

    test.each([' demo:a2a', '123abc', 'not-a-uri', ':missing-scheme'])(
        'trigger-agreement rejects invalid identifier string %p before resolution',
        async (badId) => {
            const resolveAgreementId = jest.fn();
            const triggerAgreement = jest.fn();
            const service = new ApapA2AService({ resolveAgreementId, triggerAgreement } as any);

            await expect(service.execute(
                context(['apap:trigger:invoke']),
                { skillId: 'trigger-agreement', input: { id: badId, request: {} } },
            )).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });

            expect(resolveAgreementId).not.toHaveBeenCalled();
            expect(triggerAgreement).not.toHaveBeenCalled();
        },
    );
    describe.each([
        ['get-template', 'apap:templates:read', 'getTemplateById'],
        ['get-agreement', 'apap:agreements:read', 'getAgreementById'],
        ['trigger-agreement', 'apap:trigger:invoke', 'triggerAgreement'],
    ])('%s identifier validation', (skillId, scope, operationName) => {
        test.each([true, false, [1], [2], [], null, {}, '', ' ', 'abc', 0, -1, 1.5, 2147483648, '2147483648', '9007199254740991', '9007199254740993'])('rejects %p before the operation', async (id) => {
            const operation = jest.fn().mockResolvedValue({});
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await expect(service.execute(context([scope]), { skillId, input: { id, ...(skillId === 'trigger-agreement' ? { request: {} } : {}) } }))
                .rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
            expect(operation).not.toHaveBeenCalled();
        });
        test.each([[1, 1], ['1', 1], ['1.0', 1], ['1e2', 100], [2147483647, 2147483647], ['2147483647', 2147483647]])('accepts %p as %p', async (id, expected) => {
            const operation = jest.fn().mockResolvedValue({});
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await service.execute(context([scope]), { skillId, input: { id, ...(skillId === 'trigger-agreement' ? { request: {} } : {}) } });
            expect(operation).toHaveBeenCalledTimes(1);
            expect(operation.mock.calls[0][1]).toBe(expected);
        });
    });

    describe.each([
        ['list-templates', 'apap:templates:read', 'listTemplates'],
        ['list-agreements', 'apap:agreements:read', 'listAgreements'],
    ])('%s paging validation', (skillId, scope, operationName) => {
        test.each([
            ['limit', true], ['limit', false], ['limit', [5]], ['limit', []], ['limit', null], ['limit', {}],
            ['limit', ''], ['limit', 'abc'], ['limit', 0], ['limit', 101], ['limit', 1.5],
            ['offset', true], ['offset', [5]], ['offset', null], ['offset', {}], ['offset', ''], ['offset', ' '], ['offset', 'abc'], ['offset', -1], ['offset', 1.5], ['offset', 2147483648], ['offset', '2147483648'],
        ])('rejects %s %p before the operation', async (field, value) => {
            const operation = jest.fn().mockResolvedValue([]);
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await expect(service.execute(context([scope]), { skillId, input: { [field]: value } }))
                .rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
            expect(operation).not.toHaveBeenCalled();
        });
        test.each([
            [{}, {}],
            [{ limit: 1, offset: 0 }, { limit: 1, offset: 0 }],
            [{ limit: '100', offset: '5' }, { limit: 100, offset: 5 }],
            [{ limit: '1e1', offset: '2.0' }, { limit: 10, offset: 2 }],
        ])('accepts %p as %p', async (input, expected) => {
            const operation = jest.fn().mockResolvedValue([]);
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await service.execute(context([scope]), { skillId, input });
            expect(operation).toHaveBeenCalledTimes(1);
            expect(operation.mock.calls[0][1]).toEqual(expected);
        });
    });

});

describe('Explicit null skill input', () => {
    test.each([
        ['list-templates', 'apap:templates:read', 'listTemplates'],
        ['list-agreements', 'apap:agreements:read', 'listAgreements'],
    ])('%s rejects null before invoking its operation',
        async (skillId, scope, operationName) => {
            const operation = jest.fn().mockResolvedValue([]);
            const service = new ApapA2AService({
                [operationName]: operation,
            });

            await expect(service.execute(
                context([scope]),
                { skillId, input: null },
            )).rejects.toMatchObject({
                code: 'INVALID_PAYLOAD',
            });

            expect(operation).not.toHaveBeenCalled();
        },
    );

    test.each([
        ['list-templates', 'apap:templates:read', 'listTemplates'],
        ['list-agreements', 'apap:agreements:read', 'listAgreements'],
    ])('%s still accepts omitted input',
        async (skillId, scope, operationName) => {
            const operation = jest.fn().mockResolvedValue([]);
            const service = new ApapA2AService({
                [operationName]: operation,
            });

            await expect(service.execute(
                context([scope]),
                { skillId },
            )).resolves.toEqual({
                skillId,
                result: [],
            });

            expect(operation).toHaveBeenCalledTimes(1);
            expect(operation.mock.calls[0][1]).toEqual({});
        },
    );
});

import { AxiosInstance } from 'axios'
import { getAppConfig, getProfileStr } from '../config'
import { parseYaml } from '../utils/yaml'
import { getInstanceRuntimeConfig } from './instanceManager'
import { getInstanceAxios } from './mihomoApi'

function isGroupDetail(
  proxy: ControllerProxiesDetail | ControllerGroupDetail | undefined
): proxy is ControllerGroupDetail {
  return Boolean(proxy && 'all' in proxy)
}

async function fetchProviderMap(
  client: AxiosInstance,
  names: Set<string>,
  providerNames: Set<string>,
  fallbackAll: boolean
): Promise<Record<string, ControllerProxiesDetail>> {
  if (names.size === 0) return {}

  const list =
    fallbackAll || providerNames.size > 8
      ? Object.values(((await client.get('/providers/proxies')) as ControllerProxyProviders).providers)
      : await Promise.all(
          [...providerNames].map(
            (name) =>
              client.get(`/providers/proxies/${encodeURIComponent(name)}`) as Promise<ControllerProxyProviderDetail>
          )
        )

  const result: Record<string, ControllerProxiesDetail> = {}
  for (const provider of list) {
    for (const proxy of provider.proxies ?? []) {
      if (names.has(proxy.name)) {
        result[proxy.name] = proxy
      }
    }
  }
  return result
}

export async function instanceGroups(instanceId: string): Promise<ControllerMixedGroup[]> {
  const client = getInstanceAxios(instanceId)
  const runtime = getInstanceRuntimeConfig(instanceId)
  const mode = runtime?.mode || 'rule'
  if (mode === 'direct') return []

  const proxies = (await client.get('/proxies')) as ControllerProxies
  const rawGroups: { group: ControllerGroupDetail & { testUrl?: string }; providers: string[] }[] =
    []

  const proxyGroups = (runtime?.['proxy-groups'] ?? []) as Array<{
    name: string
    url?: string
    use?: string[]
  }>
  for (const cfgGroup of proxyGroups) {
    const detail = proxies.proxies[cfgGroup.name]
    if (isGroupDetail(detail) && !detail.hidden) {
      rawGroups.push({
        group: { ...detail, testUrl: cfgGroup.url },
        providers: cfgGroup.use || []
      })
    }
  }

  if (!rawGroups.some(({ group }) => group.name === 'GLOBAL')) {
    const globalDetail = proxies.proxies['GLOBAL']
    if (isGroupDetail(globalDetail) && !globalDetail.hidden) {
      rawGroups.push({ group: globalDetail, providers: [] })
    }
  }

  const missing = new Set<string>()
  const providers = new Set<string>()
  let fallbackAll = false

  for (const { group, providers: groupProviders } of rawGroups) {
    for (const memberName of group.all) {
      if (!proxies.proxies[memberName]) {
        missing.add(memberName)
        if (groupProviders.length > 0) {
          groupProviders.forEach((p) => providers.add(p))
        } else {
          fallbackAll = true
        }
      }
    }
  }

  const extraMap = await fetchProviderMap(client, missing, providers, fallbackAll)
  const mixedGroups: ControllerMixedGroup[] = rawGroups.map(({ group }) => ({
    ...group,
    all: group.all
      .map((memberName) => proxies.proxies[memberName] || extraMap[memberName])
      .filter((item): item is ControllerProxiesDetail | ControllerGroupDetail => Boolean(item))
  }))

  if (mode === 'global') {
    const idx = mixedGroups.findIndex((g) => g.name === 'GLOBAL')
    if (idx > 0) mixedGroups.unshift(mixedGroups.splice(idx, 1)[0])
  }
  return mixedGroups
}

export async function instanceChangeProxy(
  instanceId: string,
  group: string,
  proxy: string
): Promise<ControllerProxiesDetail> {
  return await getInstanceAxios(instanceId).put(`/proxies/${encodeURIComponent(group)}`, {
    name: proxy
  })
}

export async function instanceUnfixedProxy(
  instanceId: string,
  group: string
): Promise<ControllerProxiesDetail> {
  return await getInstanceAxios(instanceId).delete(`/proxies/${encodeURIComponent(group)}`)
}

export async function instanceProxyDelay(
  instanceId: string,
  proxy: string,
  url?: string,
  provider?: string
): Promise<ControllerProxiesDelay> {
  const { delayTestUrl, delayTestTimeout } = await getAppConfig()
  const endpoint = provider
    ? `/providers/proxies/${encodeURIComponent(provider)}/${encodeURIComponent(proxy)}/healthcheck`
    : `/proxies/${encodeURIComponent(proxy)}/delay`
  return await getInstanceAxios(instanceId).get(endpoint, {
    params: {
      url: url || delayTestUrl || 'https://www.gstatic.com/generate_204',
      timeout: delayTestTimeout || 5000
    }
  })
}

export async function instanceGroupDelay(
  instanceId: string,
  group: string,
  url?: string
): Promise<ControllerGroupDelay> {
  const { delayTestUrl, delayTestTimeout } = await getAppConfig()
  return await getInstanceAxios(instanceId).get(`/group/${encodeURIComponent(group)}/delay`, {
    params: {
      url: url || delayTestUrl || 'https://www.gstatic.com/generate_204',
      timeout: delayTestTimeout || 5000
    }
  })
}

export async function instanceConnections(instanceId: string): Promise<ControllerConnections> {
  return await getInstanceAxios(instanceId).get('/connections')
}

export async function instanceCloseConnections(instanceId: string, name?: string): Promise<void> {
  const client = getInstanceAxios(instanceId)
  if (!name) {
    await client.delete('/connections')
    return
  }
  const info = (await client.get('/connections')) as ControllerConnections
  const list = info?.connections?.filter((c) => c.chains?.includes(name)) ?? []
  await Promise.all(
    list.map((c) => client.delete(`/connections/${encodeURIComponent(c.id)}`).catch(() => {}))
  )
}

export async function instanceUpdateProxyProviders(
  instanceId: string,
  name: string
): Promise<void> {
  await getInstanceAxios(instanceId).put(`/providers/proxies/${encodeURIComponent(name)}`)
}

export async function getProfileProxyOptions(profileId: string): Promise<ProfileProxyOptions> {
  if (!profileId) {
    return { groups: [], proxies: [] }
  }
  const rawStr = await getProfileStr(profileId)
  const parsed = parseYaml<Record<string, unknown>>(rawStr)
  if (!parsed || typeof parsed !== 'object') {
    return { groups: [], proxies: [] }
  }

  const rawProxies = Array.isArray(parsed['proxies']) ? parsed['proxies'] : []
  const proxies: { name: string; type: string }[] = []
  for (const item of rawProxies) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string') {
      const rec = item as Record<string, unknown>
      proxies.push({
        name: String(rec.name),
        type: typeof rec.type === 'string' ? rec.type : ''
      })
    }
  }

  const rawGroups = Array.isArray(parsed['proxy-groups']) ? parsed['proxy-groups'] : []
  const groups: ProfileProxyGroupOption[] = []
  for (const item of rawGroups) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string') {
      const rec = item as Record<string, unknown>
      const members = Array.isArray(rec.proxies)
        ? rec.proxies.filter((p): p is string => typeof p === 'string' && p.length > 0)
        : []
      groups.push({
        name: String(rec.name),
        type: typeof rec.type === 'string' ? rec.type : '',
        proxies: members
      })
    }
  }

  return { groups, proxies }
}

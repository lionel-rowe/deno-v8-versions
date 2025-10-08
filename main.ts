import * as semver from '@std/semver'
import { assert } from '@std/assert/assert'
import * as toml from '@std/toml'
import { z } from 'zod'
import { HttpSaver } from '@li/http-saver'

type Dependency = z.infer<typeof Dependency>
const Dependency = z.union([
	z.string(),
	z.object({
		version: z.string(),
	}).loose(),
	z.object({
		path: z.string(),
	}).loose(),
	z.object({
		version: z.string(),
		path: z.string(),
	}).loose(),
])

type CargoToml = z.infer<typeof CargoToml>
const CargoToml = z.object({
	workspace: z.object({
		dependencies: z.record(z.string(), Dependency).optional(),
	}).optional(),
	dependencies: z.record(z.string(), Dependency).optional(),
}).loose()

async function fetchAndParseCargoToml(url: string, dependencyName: string): Promise<string> {
	const response = await fetch(url)
	if (!response.ok) {
		throw new Error(`Failed to fetch Cargo.toml from ${url}: ${response.status}`)
	}
	const version = parseCargoToml(await response.text(), dependencyName)
	if (version == null) {
		throw new Error(`Could not find ${dependencyName} version in Cargo.toml from ${url}`)
	}
	return version
}

/**
 * Parse a Cargo.toml file and extract a specific dependency version
 */
function parseCargoToml(cargoTomlText: string, dependencyName: string): string | null {
	const cargoTomlData = CargoToml.parse(toml.parse(cargoTomlText))

	return getVersionFromDependency(cargoTomlData.workspace?.dependencies?.[dependencyName]) ??
		getVersionFromDependency(cargoTomlData.dependencies?.[dependencyName]) ??
		null
}

function getVersionFromDependency(dependency?: Dependency) {
	if (typeof dependency === 'string') {
		return dependency
	} else if (
		typeof dependency === 'object' &&
		typeof dependency.version === 'string'
	) {
		return dependency.version
	}

	return null
}

/**
 * V8 versioning:
 * - https://v8.dev/docs/version-numbers
 *
 * Dependency chain (see dependency versions in `Cargo.toml`):
 * - https://github.com/denoland/deno
 * - https://github.com/denoland/deno_core
 * - https://github.com/denoland/rusty_v8
 */
export async function getV8Version(denoVersion: string): Promise<string> {
	// Get the Cargo.toml file for the specific Deno version
	const cargoTomlUrl = `https://raw.githubusercontent.com/denoland/deno/v${denoVersion}/Cargo.toml`

	try {
		const denoCoreVersion = await fetchAndParseCargoToml(cargoTomlUrl, 'deno_core')

		// Get the Cargo.toml from deno_core to find rusty_v8 version
		const denoCoreCargoUrl = `https://raw.githubusercontent.com/denoland/deno_core/${denoCoreVersion}/Cargo.toml`

		// Find the v8 version (this is actually the rusty_v8 version)
		const rustyV8Version = await fetchAndParseCargoToml(denoCoreCargoUrl, 'v8')

		// Get the actual V8 version from rusty_v8 README
		const rustyV8ReadmeUrl = `https://raw.githubusercontent.com/denoland/rusty_v8/v${rustyV8Version}/README.md`
		const rustyV8ReadmeResponse = await fetch(rustyV8ReadmeUrl)
		if (!rustyV8ReadmeResponse.ok) {
			throw new Error(
				`Failed to fetch rusty_v8 README for version ${rustyV8Version}: ${rustyV8ReadmeResponse.status}`,
			)
		}

		const rustyV8Readme = await rustyV8ReadmeResponse.text()

		// Extract the actual V8 version from the README
		// TODO: would be better to extract this info from structured data somehow
		const actualV8VersionMatch = rustyV8Readme.match(/^\s*V8\s+Version:\s*(.+?)\s*\.?\s*$/im)
		if (!actualV8VersionMatch) {
			throw new Error(`Could not find actual V8 version in rusty_v8 README for version ${rustyV8Version}`)
		}

		return actualV8VersionMatch[1]
	} catch (error) {
		console.error(
			`Error getting V8 version for Deno ${denoVersion}:`,
			error instanceof Error ? error.message : String(error),
		)
		throw error
	}
}

/**
 * Get all V8 versions since a specific Deno version.
 *
 * https://github.com/denoland/deno/releases/
 *
 * @param denoVersion inclusive
 */
async function getAllV8VersionsSince(denoVersion: string): Promise<
	Record<
		string, // deno version
		string // v8 version
	>
> {
	// 1. get commit hashes of all Deno releases since `denoVersion` using github API
	const versions: string[] = await getDenoVersionsSince(denoVersion)

	// 2. get V8 version for each Deno version using github API
	const v8Versions = await Promise.all(
		versions.map(async (deno) => {
			try {
				const v8 = await getV8Version(deno)
				return { deno: deno, v8: v8 }
			} catch (error) {
				console.warn(
					`Skipping Deno ${deno} due to error:`,
					error instanceof Error ? error.message : String(error),
				)
				return null
			}
		}),
	)

	// 3. filter out failed versions and remove duplicates
	const validVersions = v8Versions.filter((v) => v !== null)

	// Remove duplicate V8 versions, keeping the first occurrence (earliest Deno version)
	const uniqueVersions: { deno: string; v8: string }[] = []
	const seenV8Versions = new Set<string>()

	for (const version of validVersions) {
		if (!seenV8Versions.has(version.v8)) {
			seenV8Versions.add(version.v8)
			uniqueVersions.push(version)
		}
	}

	return Object.fromEntries(uniqueVersions.map((v) => [v.deno, v.v8]))
}

/**
 * Get all Deno release versions since a specific version using GitHub API
 */
async function getDenoVersionsSince(sinceVersion: string): Promise<string[]> {
	const versions: string[] = []
	let page = 1
	let hasMore = true

	while (hasMore) {
		const response = await fetch(
			`https://api.github.com/repos/denoland/deno/releases?page=${page}&per_page=100`,
		)

		if (!response.ok) {
			throw new Error(`Failed to fetch Deno releases: ${response.status} ${response.statusText}`)
		}

		const releases = await response.json() as Array<{ tag_name: string; prerelease: boolean; draft: boolean }>

		if (releases.length === 0) {
			hasMore = false
			break
		}

		for (const release of releases) {
			// Skip prereleases and drafts
			if (release.prerelease || release.draft) {
				continue
			}

			// Remove 'v' prefix from tag name
			const version = release.tag_name.replace(/^v/, '')

			try {
				// Use semver to compare versions
				if (semver.compare(semver.parse(version), semver.parse(sinceVersion)) >= 0) {
					versions.push(version)
				} else {
					// Since releases are sorted by date (newest first), once we hit an older version, we can stop
					hasMore = false
					break
				}
			} catch (error) {
				console.warn(
					`Skipping invalid version ${version}:`,
					error instanceof Error ? error.message : String(error),
				)
			}
		}

		page++
	}

	// Sort versions in ascending order (oldest first)
	versions.sort((a, b) => semver.compare(semver.parse(a), semver.parse(b)))

	return versions
}

if (import.meta.main) {
	using _ = new HttpSaver().stubFetch()

	const FILE_PATH = 'versions.json'
	const SINCE_VERSION = Deno.args[0]
	assert(SINCE_VERSION, 'Please provide a Deno version as the first argument.')
	const versions = await getAllV8VersionsSince(SINCE_VERSION)
	const all = sortKeys(Object.assign(
		await new Response((await Deno.open(FILE_PATH)).readable).json(),
		versions,
	))
	await Deno.writeTextFile(FILE_PATH, JSON.stringify(all, null, '\t') + '\n')
}

function sortKeys<T>(obj: T): T {
	if (!isObj(obj)) return obj
	return Object.fromEntries(
		Object.entries(obj)
			.sort(([a], [b]) => a.localeCompare(b, 'und', { numeric: true }))
			.map(([k, v]) => [k, sortKeys(v)]),
	) as T
}

function isObj(v: unknown): v is Record<string, unknown> {
	return v != null && typeof v === 'object' && !Array.isArray(v)
}

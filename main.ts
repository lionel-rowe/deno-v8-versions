import * as semver from '@std/semver'
import { assert } from '@std/assert/assert'
import * as toml from '@std/toml'
import { z } from 'zod'
import { HttpSaver } from '@li/http-saver'

const DependencySchema = z.union([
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

const CargoTomlSchema = z.object({
	workspace: z.object({
		dependencies: z.record(z.string(), DependencySchema).optional(),
	}).optional(),
	dependencies: z.record(z.string(), DependencySchema).optional(),
}).loose()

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
		const response = await fetch(cargoTomlUrl)
		if (!response.ok) {
			throw new Error(`Failed to fetch Cargo.toml for Deno ${denoVersion}: ${response.status}`)
		}

		const cargoTomlText = await response.text()
		const cargoTomlData = CargoTomlSchema.parse(toml.parse(cargoTomlText))

		// Find the deno_core version in the workspace dependencies
		let denoCoreVersion: string | undefined

		// Check workspace.dependencies first
		const workspaceDenoCoreEntry = cargoTomlData.workspace?.dependencies?.deno_core
		if (workspaceDenoCoreEntry) {
			if (typeof workspaceDenoCoreEntry === 'string') {
				denoCoreVersion = workspaceDenoCoreEntry
			} else if (
				typeof workspaceDenoCoreEntry === 'object' && typeof workspaceDenoCoreEntry.version === 'string'
			) {
				denoCoreVersion = workspaceDenoCoreEntry.version
			}
		}

		// If not found in workspace, check regular dependencies
		if (!denoCoreVersion) {
			const regularDenoCoreEntry = cargoTomlData.dependencies?.deno_core
			if (regularDenoCoreEntry) {
				if (typeof regularDenoCoreEntry === 'string') {
					denoCoreVersion = regularDenoCoreEntry
				} else if (
					typeof regularDenoCoreEntry === 'object' && typeof regularDenoCoreEntry.version === 'string'
				) {
					denoCoreVersion = regularDenoCoreEntry.version
				}
			}
		}
		if (!denoCoreVersion) {
			throw new Error(`Could not find deno_core version in Cargo.toml for Deno ${denoVersion}`)
		}

		// Get the Cargo.toml from deno_core to find rusty_v8 version
		const denoCoreCargoUrl = `https://raw.githubusercontent.com/denoland/deno_core/${denoCoreVersion}/Cargo.toml`
		const denoCoreResponse = await fetch(denoCoreCargoUrl)
		if (!denoCoreResponse.ok) {
			throw new Error(
				`Failed to fetch deno_core Cargo.toml for version ${denoCoreVersion}: ${denoCoreResponse.status}`,
			)
		}

		const denoCoreCargoText = await denoCoreResponse.text()
		const denoCoreCargoData = CargoTomlSchema.parse(toml.parse(denoCoreCargoText))

		// Find the v8 version (this is actually the rusty_v8 version)
		let rustyV8Version: string | undefined

		// Check workspace.dependencies first
		const workspaceV8Entry = denoCoreCargoData.workspace?.dependencies?.v8
		if (workspaceV8Entry) {
			if (typeof workspaceV8Entry === 'string') {
				rustyV8Version = workspaceV8Entry
			} else if (
				typeof workspaceV8Entry === 'object' && 'version' in workspaceV8Entry &&
				typeof workspaceV8Entry.version === 'string'
			) {
				rustyV8Version = workspaceV8Entry.version
			}
		}

		// If not found in workspace, check regular dependencies
		if (!rustyV8Version) {
			const regularV8Entry = denoCoreCargoData.dependencies?.v8
			if (regularV8Entry) {
				if (typeof regularV8Entry === 'string') {
					rustyV8Version = regularV8Entry
				} else if (
					typeof regularV8Entry === 'object' && 'version' in regularV8Entry &&
					typeof regularV8Entry.version === 'string'
				) {
					rustyV8Version = regularV8Entry.version
				}
			}
		}
		if (!rustyV8Version) {
			throw new Error(`Could not find v8 version in deno_core Cargo.toml for version ${denoCoreVersion}`)
		}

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
		const actualV8VersionMatch = rustyV8Readme.match(/V8 Version:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/)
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
	const validVersions = v8Versions.filter((v): v is { deno: string; v8: string } => v !== null)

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

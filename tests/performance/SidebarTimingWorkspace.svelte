<script module lang="ts">
  import type { TimingSource } from './measure-moves';

  declare const SIDEBAR_TIMING_SOURCE: TimingSource;
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { getIdentifier } from '@tauri-apps/api/app';
  import { isTauri } from '@tauri-apps/api/core';
  import Workspace from '../../src/lib/components/Workspace.svelte';
  import type { BackupV8 } from '../../src/lib/sync/backup';
  import type { WorkspaceController } from '../../src/lib/workspace/controller';
  import fixture from '../fixtures/library-backups/very-large.json.gz?url&inline';
  import { measureSidebar, type SidebarSample } from './measure-sidebar';
  import {
    prepareSidebarFixture,
    SidebarTimingRepository,
  } from './sidebar-fixture';

  const identifier = 'tech.barbajoe.scratchtree.sidebarsearch.benchmark';
  let repository = $state.raw<SidebarTimingRepository>();
  let output = $state('');
  let fixtureBytes = 0;

  async function finish(result: { samples?: SidebarSample[]; error?: string }) {
    output = JSON.stringify({
      ...result,
      source: SIDEBAR_TIMING_SOURCE,
      items: repository?.snapshot.items.length,
      fixtureBytes,
      userAgent: navigator.userAgent,
      width: innerWidth,
      height: innerHeight,
    });
    if (isTauri())
      await fetch('http://127.0.0.1:4613/results', {
        method: 'POST',
        mode: 'no-cors',
        body: output,
      });
  }

  function fail(error: unknown) {
    void finish({ error: String(error) });
  }

  async function prepare() {
    if (isTauri() && (await getIdentifier()) !== identifier)
      throw new Error('Expected the disposable Sidebar timing application.');
    const source = fixture.split(';base64,')[1];
    if (source === undefined) throw new Error('Expected an inline fixture.');
    const bytes = Uint8Array.from(atob(source), (c) => c.charCodeAt(0));
    const backup: BackupV8 = await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).json();
    fixtureBytes = prepareSidebarFixture(backup);
    repository = new SidebarTimingRepository();
    repository.snapshot = {
      items: backup.library.items,
      drafts: backup.device.drafts,
      undoDeleteIds: backup.device.undoDeleteIds,
    };
  }

  onMount(() => void prepare().catch(fail));

  function ready(controller: WorkspaceController) {
    if (repository)
      void measureSidebar(controller, repository).then(
        (samples) => finish({ samples }),
        fail,
      );
  }
</script>

{#if repository}
  <Workspace {repository} onready={ready} />
{/if}
{#if output}<output hidden data-sidebar-report>{output}</output>{/if}

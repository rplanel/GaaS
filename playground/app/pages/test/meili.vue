<script setup lang="ts">
import type { CategoricalHeaderProps } from '#layers/@gaas/ui/app/components/meili/index/dataTable/header/Categorical.vue'
import type { ContinuousHeaderProps } from '#layers/@gaas/ui/app/components/meili/index/dataTable/header/Continuous.vue'
import type { MeiliDataTableColumnType } from '#layers/@gaas/ui/app/composables/meili/useMeiliDataTableColumns'
// import type { FacetDistribution, FacetStats } from 'meilisearch'
// import type { MeiliDataTableColumnType } from '#components/meili/MeiliDataTable/types/meili-data-table-column-type'
import type { TableColumn } from '@nuxt/ui'
import type { Column, SortingState } from '@tanstack/table-core'
import { MeiliIndexDataTableSortColumn } from '#components'
import { useMeiliDataTableColumns } from '#layers/@gaas/ui/app/composables/meili/useMeiliDataTableColumns'

const defaultColumnWidth = 80

const metaClass = {
  th: 'truncate align-top min-w-[80px] w-[80px] max-w-[80px]',
}

// category column conf
const categoryWidth = 200

// const categoryHeight = ref(45)
const categoryMetaClass = computed(() => {
  return {
    th: 'truncate align-top min-w-[200px] w-[200px] max-w-[200px]',
    // th: `truncate align-top`,
  }
})

interface WorldCity {
  geonameid: number
  name: string
  country: string
  timezone: string
  population: number
}

const indexName = 'world_cities'

const columns = computed<Array<TableColumn<WorldCity> & { type?: MeiliDataTableColumnType }>>(() => {
  return [{
    accessorKey: 'geonameid',
    header: 'ID',
    size: defaultColumnWidth,
    meta: { class: { ...metaClass } },
    type: 'none',

  }, {
    accessorKey: 'name',
    header: ({ column }) => {
      // A generic component through `h()` takes `unknown` for its type
      // parameter, so the column is widened to match.
      return h(MeiliIndexDataTableSortColumn, { column: column as Column<unknown>, label: 'Name' })
    },
    size: defaultColumnWidth,
    meta: {
      class: { ...metaClass },

    },
    type: 'none',
    // size: 80,
    // enableResizing: false,
  }, {
    accessorKey: 'country',
    enableSorting: false,
    meta: {
      class: { ...toValue(categoryMetaClass) },
    },
    header: 'Country',
    // minSize: 150,
    size: categoryWidth,
    // enableResizing: false,
    // maxSize: categoryWidth.value + 30,
    type: 'categorical',
  }, {
    accessorKey: 'timezone',
    meta: {
      class: { ...toValue(categoryMetaClass) },
    },
    header: 'Timezone',
    // minSize: 150,
    size: categoryWidth,
    // enableResizing: false,
    // maxSize: categoryWidth.value + 30,
    type: 'categorical',
  }, {
    accessorKey: 'population',
    header: 'Population',
    meta: {
      class: { ...toValue(categoryMetaClass) },
    },
    size: categoryWidth,
    // minSize: 150,
    // size: 200,
    // enableResizing: false,
    type: 'continuous',
  }]
})

const {
  categoricalColumns,
  continuousColumns,
  continuousColumnModels,
  continuousMeiliFilter,
} = useMeiliDataTableColumns<WorldCity>({ columns })

const sorting = computed<SortingState>(() => {
  return [
    {
      id: 'country',
      desc: false,
    },
    {
      id: 'name',
      desc: true,
    },
  ]
})

/**
 * What `MeiliIndexDataTable` adds to every `<column>-header` slot on top of
 * the table's header context (`facetSlotProps` in its `DataTable.vue`). Its
 * slots are untyped, so without this the header components look unfed.
 */
type FacetHeaderSlotProps = Pick<CategoricalHeaderProps<WorldCity>, 'facetDistribution' | 'facetStats' | 'searchParams' | 'addFilter' | 'totalHits' | 'numberOfDocuments' | 'maxValuesPerFacet'>
  & Pick<ContinuousHeaderProps<WorldCity>, 'initialFacetStats'>

function asFacetHeaderProps<P>(headerProps: P) {
  return headerProps as P & FacetHeaderSlotProps
}

const columnPinning = ref({
  left: ['geonameid'],
})
</script>

<template>
  <UDashboardPanel id="meili-data-table" title="Meili Data Table">
    <template #header>
      <UDashboardNavbar title="Datatable powered by Meilisearch">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
      </UDashboardNavbar>
    </template>
    <template #body>
      <MeiliIndexDataTable
        v-model:column-pinning="columnPinning"
        :debug="false"
        :title="`Data Table for '${indexName}' Meili Index`"
        :meili-index="indexName"
        :sorting-state="sorting"
        :meili-filters="continuousMeiliFilter"
        :table-props="{
          columns,
        }"
      >
        <template #header>
          <span class="text-lg font-medium">
            Data Table for
            <span class="bg-neutral-600 rounded-md p-1">{{ indexName }} </span>
            Meili Index
          </span>
        </template>

        <template v-for="catColumn in categoricalColumns" :key="catColumn.accessorKey" #[`${catColumn.accessorKey}-header`]="headerProps">
          <MeiliIndexDataTableHeaderCategorical
            :index-name="indexName"
            :title="typeof headerProps.column.columnDef.header === 'string' ? headerProps.column.columnDef.header : headerProps.column.id"
            :facet-attribute="headerProps.column.id"
            :width="categoryWidth"
            v-bind="asFacetHeaderProps(headerProps)"
          />
        </template>

        <!-- continuous column -->
        <template v-for="contColumn in continuousColumns" :key="contColumn.accessorKey" #[`${contColumn.accessorKey}-header`]="headerProps">
          <MeiliIndexDataTableHeaderContinuous
            v-model="continuousColumnModels[contColumn.accessorKey as string]"
            :index-name="indexName"
            :title="typeof headerProps.column.columnDef.header === 'string' ? headerProps.column.columnDef.header : headerProps.column.id"
            :width="categoryWidth"
            v-bind="asFacetHeaderProps(headerProps)"
            :total-hits="asFacetHeaderProps(headerProps).totalHits ?? 0"
          />
        </template>
      </MeiliIndexDataTable>

      <div>
        group badge test
        <BadgeGroup :max="2">
          <UBadge label="Badge 1" />
          <UBadge label="Badge 2" />
          <UBadge label="Badge 3" />
        </BadgeGroup>
      </div>
    </template>
  </UDashboardPanel>
</template>

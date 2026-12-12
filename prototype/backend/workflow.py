"""Routing for the saved workflow canvas. No storage, model calls or layout state."""
import re
from graphlib import CycleError, TopologicalSorter


KINDS = ("trigger", "prompt", "agent", "condition", "approval", "output")


def condition_branch(fields, value):
    op = fields.get("op", "contains")
    needle = str(fields.get("value") or "")
    if op == "contains":
        passed = needle in value
    elif op == "equals":
        passed = value == needle
    elif op == "empty":
        passed = not value.strip()
    elif op == "regex":
        try:
            passed = re.search(needle, value) is not None
        except re.error as error:
            raise ValueError(f"条件正则表达式无效：{error}") from error
    else:
        raise ValueError(f"未知条件运算符：{op}")
    return "yes" if passed else "no"


class WorkflowPlan:
    def __init__(self, graph, start=None):
        self.nodes = {}
        nodes, edges = graph.get("nodes", []), graph.get("edges", [])
        if not isinstance(nodes, list) or not isinstance(edges, list):
            raise ValueError("工作流节点和连线必须是列表")
        for node in nodes:
            if not isinstance(node, dict) or not isinstance(node.get("id"), str) or not node["id"].strip():
                raise ValueError("工作流节点缺少编号")
            if node.get("kind") in ("note", "text", "shape"):
                continue
            if node["id"] in self.nodes or node.get("kind") not in KINDS or not isinstance(node.get("fields", {}), dict):
                raise ValueError("工作流节点重复或格式无效")
            self.nodes[node["id"]] = node
        if not self.nodes:
            raise ValueError("工作流还没有可运行节点")
        if start is not None and start not in self.nodes:
            raise ValueError("起点不是可运行节点")
        self.parents = {key: [] for key in self.nodes}
        # The minimal linear API also accepts a node list without any lines.
        # Once one line exists, only the explicit graph is authoritative.
        if not edges:
            ids = list(self.nodes)
            edges = [{"from": src, "to": dst} for src, dst in zip(ids, ids[1:])]
        branches = set()
        for edge in edges:
            if not isinstance(edge, dict) or edge.get("type", "text") != "text":
                raise ValueError("工作流连线格式无效")
            src, dst, branch = edge.get("from"), edge.get("to"), edge.get("branch")
            if not all(isinstance(key, str) and key in self.nodes for key in (src, dst)):
                raise ValueError("连线指向不存在或不可运行的节点")
            if self.nodes[src]["kind"] == "condition":
                if branch not in ("yes", "no") or (src, branch) in branches:
                    raise ValueError("条件连线必须标明是或否，每个分支只能连接一次")
                branches.add((src, branch))
            elif branch is not None:
                raise ValueError("只有条件节点可以设置分支")
            if (src, branch) in self.parents[dst]:
                raise ValueError("工作流存在重复连线")
            self.parents[dst].append((src, branch))
        try:
            dependencies = {key: [src for src, _ in links] for key, links in self.parents.items()}
            self.order = tuple(TopologicalSorter(dependencies).static_order())
        except CycleError as error:
            raise ValueError("工作流包含循环连线，请先断开回路再运行") from error
        self.triggers = {key for key, node in self.nodes.items() if node["kind"] == "trigger"}
        # A prompt in the outline is a data input, not a second trigger.
        # Resolve it only when a consumer on the selected route needs it.
        self.inputs = {}
        for edge in edges:
            src = edge["from"]
            if src != start and self.nodes[src]["kind"] == "prompt" and not self.parents[src]:
                self.inputs.setdefault(src, set()).add(edge["to"])
        self.entries = {start} if start else self.triggers
        if not self.entries:
            connected = {edge["from"] for edge in edges}
            self.entries = {key for key, links in self.parents.items()
                            if (links or key in connected or not edges)
                            and all(src in self.inputs for src, _ in links)}

    def pending(self, latest, initial=None):
        """Yield nodes with their input. None means skipped, empty text is valid data."""
        for key in self.order:
            if key in latest or key in self.inputs:
                continue
            links = self.parents[key]
            active = {src for src, branch in links if src not in self.inputs
                      and latest[src]["status"] == "done" and latest[src].get("branch") == branch}
            reachable = key in self.entries or bool(active)
            for src, _ in links:
                if src not in self.inputs or src in latest:
                    continue
                if reachable:
                    yield src, ""
                elif all(target == key or target in latest for target in self.inputs[src]):
                    yield src, None
            if not reachable:
                yield key, None
                continue
            sources = [src for src, _ in links if src in self.inputs or (src in active and src not in self.triggers)]
            values = [latest[src]["output"] for src in dict.fromkeys(sources)]
            if initial is not None and not values and self.nodes[key]["kind"] not in ("trigger", "prompt"):
                values.append(initial)
            if len(values) < 2:
                yield key, values[0] if values else ""
            else:
                yield key, "\n\n".join(f"Input {i}:\n{value}" for i, value in enumerate(values, 1))
